package bridge

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/dxx-rebirth/dxx-gateway/internal/webrtc"
	"github.com/dxx-rebirth/dxx-gateway/internal/wskeepalive"
)

const maxSignalSize = 16 << 10

type wsMessage struct {
	typ      websocket.MessageType
	data     []byte
	oversize bool
}

type datagramIngress struct {
	bucket        *bucket
	maxFrame      int
	maxViolations int64
	violations    atomic.Int64
	failed        chan websocket.CloseError
	rtc           chan []byte
}

func (in *datagramIngress) reject(code websocket.StatusCode, reason string) {
	// Keep a terminal policy failure even if the datagram queue is full.
	select {
	case in.failed <- websocket.CloseError{Code: code, Reason: reason}:
	default:
	}
}

func (in *datagramIngress) allow(pkt []byte) bool {
	if len(pkt) == 0 {
		return false
	}
	if len(pkt) > in.maxFrame {
		in.reject(websocket.StatusMessageTooBig, "datagram too large")
		return false
	}
	if !in.bucket.allow() {
		if in.violations.Add(1) > in.maxViolations {
			in.reject(websocket.StatusPolicyViolation, "rate limit exceeded")
		}
		return false
	}
	return true
}

func (in *datagramIngress) receiveRTC(pkt []byte, isText bool) {
	allowed := in.allow(pkt)
	if isText && len(pkt) <= in.maxFrame {
		in.reject(websocket.StatusUnsupportedData, "binary frames only")
		return
	}
	if !allowed || !webrtc.Unreliable(pkt) {
		return
	}
	select {
	case in.rtc <- bytes.Clone(pkt):
	default: // UDP-style drop after policy enforcement
	}
}

// readMessages keeps the idle deadline independent of the WebSocket. A
// session can stay active on WebRTC while the WebSocket has no game traffic.
func readMessages(ctx context.Context, c *websocket.Conn, maxFrame int, signals bool, out chan<- wsMessage) {
	defer close(out)
	for {
		typ, reader, err := c.Reader(ctx)
		if err != nil {
			return
		}
		limit := maxFrame
		if typ == websocket.MessageText && signals {
			limit = maxSignalSize
		}
		data, err := io.ReadAll(io.LimitReader(reader, int64(limit+1)))
		if err != nil {
			return
		}
		oversize := len(data) > limit
		select {
		case out <- wsMessage{typ: typ, data: data, oversize: oversize}:
		case <-ctx.Done():
			return
		}
		if oversize {
			return
		}
	}
}

func writeMessages(ctx context.Context, c *websocket.Conn, out <-chan wsMessage) {
	for {
		select {
		case <-ctx.Done():
			return
		case msg := <-out:
			wctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			err := c.Write(wctx, msg.typ, msg.data)
			cancel()
			if err != nil {
				return
			}
		}
	}
}

func (b *Bridge) relay(parent context.Context, l *link, s *session, c *websocket.Conn, bucket *bucket, signals bool) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	if signals {
		c.SetReadLimit(maxSignalSize + 1)
	} else {
		c.SetReadLimit(int64(b.cfg.MaxFrame + 1))
	}
	closeForShutdown := func() {
		// Keep the WebSocket I/O context alive through the close handshake.
		c.Close(websocket.StatusGoingAway, "gateway shutting down")
	}
	select {
	case <-b.stopping:
		closeForShutdown()
		return
	default:
	}
	wsIn := make(chan wsMessage)
	go readMessages(ctx, c, b.cfg.MaxFrame, signals, wsIn)
	go wskeepalive.Run(ctx, c)

	// Keep signaling and reliable game traffic ordered without waiting
	// for WebSocket writes in the relay. End a session that cannot keep
	// up with the bounded reliable queue.
	const unreliableQueueLimit = 16
	wsOut := make(chan wsMessage, 64+unreliableQueueLimit)
	go func() {
		defer cancel()
		writeMessages(ctx, c, wsOut)
	}()
	write := func(typ websocket.MessageType, data []byte) bool {
		select {
		case wsOut <- wsMessage{typ: typ, data: data}:
			return true
		default:
			return false
		}
	}
	signal := func(msg webrtc.Signal) bool {
		data, _ := json.Marshal(msg)
		return write(websocket.MessageText, data)
	}
	if signals {
		kind := "transport-ready"
		if b.cfg.WebRTC != nil {
			kind = "webrtc-ready"
		}
		if !signal(webrtc.Signal{Type: kind}) {
			return
		}
	}

	var peer *webrtc.Peer
	var peerOpened, peerDone <-chan struct{}
	var upgradeDeadline <-chan time.Time
	var clientReady, upgraded, attempted bool
	stopPeer := func() {
		if peer != nil {
			peer.Close()
			peer, peerOpened, peerDone, upgradeDeadline, upgraded = nil, nil, nil, nil, false
		}
	}
	activate := func() bool {
		if upgraded || peer == nil || peerOpened != nil || !clientReady {
			return true
		}
		upgraded, upgradeDeadline = true, nil
		return signal(webrtc.Signal{Type: "webrtc-active"})
	}
	defer stopPeer()
	in := &datagramIngress{
		bucket: bucket, maxFrame: b.cfg.MaxFrame, maxViolations: int64(b.cfg.MaxViolations),
		failed: make(chan websocket.CloseError, 1), rtc: make(chan []byte, 64),
	}
	idle := time.NewTimer(b.cfg.IdleTimeout)
	defer idle.Stop()
	var lastPing time.Time
	for {
		select {
		case <-b.stopping:
			closeForShutdown()
			return
		default:
		}
		var data []byte
		select {
		case <-b.stopping:
			closeForShutdown()
			return
		case <-ctx.Done():
			return
		case failure := <-in.failed:
			c.Close(failure.Code, failure.Reason)
			return
		case <-s.done:
			c.Close(websocket.StatusGoingAway, "session closed")
			return
		case <-idle.C:
			c.Close(websocket.StatusGoingAway, "game session idle")
			return
		case <-upgradeDeadline:
			stopPeer()
			if !signal(webrtc.Signal{Type: "webrtc-stop"}) {
				return
			}
			continue
		case <-peerDone:
			select {
			case failure := <-in.failed:
				c.Close(failure.Code, failure.Reason)
				return
			default:
			}
			stopPeer()
			if !signal(webrtc.Signal{Type: "webrtc-stop"}) {
				return
			}
			continue
		case <-peerOpened:
			peerOpened = nil
			if !activate() {
				return
			}
			continue
		case pkt := <-s.out:
			if len(pkt) == 0 || len(pkt) > b.cfg.MaxFrame {
				continue
			}
			if upgraded && webrtc.Unreliable(pkt) && peer.Send(pkt) {
				continue
			}
			// Drop stale updates during WSS backpressure and reserve queue
			// space for ordered signaling and reliable packets.
			if webrtc.Unreliable(pkt) && len(wsOut) >= unreliableQueueLimit {
				continue
			}
			if !write(websocket.MessageBinary, pkt) {
				return
			}
			continue
		case pkt := <-in.rtc:
			if !upgraded {
				continue
			}
			idle.Reset(b.cfg.IdleTimeout)
			data = pkt
		case msg, ok := <-wsIn:
			if !ok {
				return
			}
			if msg.oversize {
				c.Close(websocket.StatusMessageTooBig, "message too large")
				return
			}
			if msg.typ == websocket.MessageBinary {
				if len(msg.data) > 0 {
					idle.Reset(b.cfg.IdleTimeout)
				}
				if !in.allow(msg.data) {
					continue
				}
				data = msg.data
				break
			}
			if !signals {
				c.Close(websocket.StatusUnsupportedData, "binary frames only")
				return
			}
			var msgSignal webrtc.Signal
			if json.Unmarshal(msg.data, &msgSignal) != nil {
				continue
			}
			switch msgSignal.Type {
			case "ping":
				now := time.Now()
				if now.Sub(lastPing) >= 500*time.Millisecond {
					lastPing = now
					if !signal(webrtc.Signal{Type: "pong"}) {
						return
					}
				}
			case "webrtc-offer":
				if attempted || b.cfg.WebRTC == nil {
					continue
				}
				attempted = true
				offerCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
				p, answer, err := b.cfg.WebRTC.Answer(offerCtx, msgSignal.SDP, in.receiveRTC, func() {
					in.reject(websocket.StatusMessageTooBig, "datagram too large")
				})
				cancel()
				if err != nil {
					if !signal(webrtc.Signal{Type: "webrtc-stop"}) {
						return
					}
					continue
				}
				peer, peerOpened, peerDone = p, p.Opened(), p.Done()
				upgradeDeadline = time.After(5 * time.Second)
				if !signal(webrtc.Signal{Type: "webrtc-answer", SDP: answer}) {
					return
				}
			case "webrtc-candidate":
				if peer != nil {
					peer.AddCandidate(msgSignal.Candidate)
				}
			case "webrtc-active":
				if peer != nil {
					clientReady = true
					if !activate() {
						return
					}
				}
			case "webrtc-stop":
				stopPeer()
			}
			continue
		}
		frame, _ := EncodeFrameIdentity(FrameData, s.id, s.ip, s.port, s.identity, s.accountID, data)
		if err := l.send(s, frame); err != nil {
			c.Close(websocket.StatusInternalError, "game server unavailable")
			return
		}
	}
}
