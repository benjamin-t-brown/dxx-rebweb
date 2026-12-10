package bridge

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"

	"github.com/dxx-rebirth/dxx-gateway/internal/joinauth"
	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
	dxxrtc "github.com/dxx-rebirth/dxx-gateway/internal/webrtc"
)

func writeSignal(t *testing.T, ctx context.Context, c *websocket.Conn, sig dxxrtc.Signal) {
	t.Helper()
	data, err := json.Marshal(sig)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Write(ctx, websocket.MessageText, data); err != nil {
		t.Fatal(err)
	}
}

func readSignal(t *testing.T, ctx context.Context, c *websocket.Conn, want string) dxxrtc.Signal {
	t.Helper()
	kind, data, err := c.Read(ctx)
	var sig dxxrtc.Signal
	if err != nil || kind != websocket.MessageText || json.Unmarshal(data, &sig) != nil || sig.Type != want {
		t.Fatalf("want %s, got %v %s (%v)", want, kind, data, err)
	}
	return sig
}

func listenLoopbackUDP(t *testing.T) *net.UDPConn {
	t.Helper()
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	return conn
}

func listenRTC(t *testing.T) (*dxxrtc.Server, int) {
	t.Helper()
	probe := listenLoopbackUDP(t)
	port := probe.LocalAddr().(*net.UDPAddr).Port
	_ = probe.Close()
	rtc, err := dxxrtc.Listen(dxxrtc.Config{Port: port, ListenIP: "127.0.0.1", PublicIP: "127.0.0.1"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = rtc.Close() })
	return rtc, port
}

func newRTCTestClient(t *testing.T, lite bool) (*webrtc.PeerConnection, *webrtc.DataChannel) {
	t.Helper()
	var settings webrtc.SettingEngine
	settings.SetLite(lite)
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	settings.SetIPFilter(net.IP.IsLoopback)
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	mux := ice.NewUDPMuxDefault(ice.UDPMuxParams{UDPConn: listenLoopbackUDP(t)})
	t.Cleanup(func() { _ = mux.Close() })
	settings.SetICEUDPMux(mux)
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	dc, err := pc.CreateDataChannel(dxxrtc.ChannelLabel, &webrtc.DataChannelInit{
		ID: new(uint16(dxxrtc.ChannelID)), Negotiated: new(true), Ordered: new(false), MaxRetransmits: new(uint16),
	})
	if err != nil {
		t.Fatal(err)
	}
	return pc, dc
}

// The mux binds loopback (a wildcard bind makes Windows Firewall prompt for
// every fresh test binary); the NAT 1:1 rewrite is independent of the bind.
func TestWebRTCPublicIPCandidateRewrite(t *testing.T) {
	probe, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	port := probe.LocalAddr().(*net.UDPAddr).Port
	_ = probe.Close()

	const publicIP = "203.0.113.10"
	rtc, err := dxxrtc.Listen(dxxrtc.Config{Port: port, ListenIP: "127.0.0.1", PublicIP: publicIP})
	if err != nil {
		t.Fatal(err)
	}
	defer rtc.Close()

	pc, _ := newRTCTestClient(t, false)
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	peer, answer, err := rtc.Answer(ctx, offer.SDP, func([]byte, bool) {}, func() {})
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()

	sd := webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer}
	desc, err := sd.Unmarshal()
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, attr := range desc.MediaDescriptions[0].Attributes {
		if attr.Key != "candidate" {
			continue
		}
		fields := strings.Fields(attr.Value)
		if len(fields) < 8 || !strings.EqualFold(fields[2], "udp") ||
			fields[4] != publicIP || fields[5] != strconv.Itoa(port) || fields[6] != "typ" || fields[7] != "host" {
			t.Fatalf("want UDP host candidate at %s:%d, got %q", publicIP, port, attr.Value)
		}
		found = true
	}
	if !found {
		t.Fatal("answer contained no ICE candidates")
	}
}

func connectRTC(t *testing.T, ctx context.Context, c *websocket.Conn, port int, ignoreMessageLimit bool) (*webrtc.DataChannel, <-chan []byte) {
	t.Helper()
	readSignal(t, ctx, c, "webrtc-ready")
	pc, dc := newRTCTestClient(t, false)
	opened := make(chan struct{})
	dc.OnOpen(func() { close(opened) })
	received := make(chan []byte, 16)
	dc.OnMessage(func(msg webrtc.DataChannelMessage) { received <- msg.Data })
	candidates := make(chan webrtc.ICECandidateInit, 16)
	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil {
			close(candidates)
		} else {
			candidates <- c.ToJSON()
		}
	})
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	writeSignal(t, ctx, c, dxxrtc.Signal{Type: "webrtc-offer", SDP: offer.SDP})
	answer := readSignal(t, ctx, c, "webrtc-answer")
	sd := webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP}
	desc, err := sd.Unmarshal()
	if err != nil {
		t.Fatal(err)
	}
	media := desc.MediaDescriptions[0]
	if limit, _ := media.Attribute("max-message-size"); limit != "1024" {
		t.Fatalf("advertised SCTP maximum = %q, want 1024", limit)
	}
	var found int
	for _, attr := range media.Attributes {
		if attr.Key == "candidate" {
			fields := strings.Fields(attr.Value)
			if len(fields) < 8 || fields[4] != "127.0.0.1" || fields[5] != strconv.Itoa(port) {
				t.Fatalf("candidate must use the mapped address and sole UDP port: %q", attr.Value)
			}
			found++
		}
	}
	if found == 0 {
		t.Fatal("answer contained no ICE candidates")
	}
	if ignoreMessageLimit {
		// Exercise the server-side receive limit with a peer that ignores
		// the advertised limit.
		sd.SDP = strings.Replace(sd.SDP, "a=max-message-size:1024\r\n", "a=max-message-size:65536\r\n", 1)
	}
	if err := pc.SetRemoteDescription(sd); err != nil {
		t.Fatal(err)
	}
	sent := 0
gather:
	for {
		select {
		case candidate, ok := <-candidates:
			if !ok {
				break gather
			}
			writeSignal(t, ctx, c, dxxrtc.Signal{Type: "webrtc-candidate", Candidate: &candidate})
			sent++
		case <-ctx.Done():
			t.Fatal("client ICE gathering timed out")
		}
	}
	if sent == 0 {
		t.Fatal("no client ICE candidates were sent")
	}
	select {
	case <-opened:
	case <-ctx.Done():
		t.Fatalf("DataChannel did not open: ICE %v, peer %v", pc.ICEConnectionState(), pc.ConnectionState())
	}
	writeSignal(t, ctx, c, dxxrtc.Signal{Type: "webrtc-active"})
	readSignal(t, ctx, c, "webrtc-active")
	return dc, received
}

func readBinary(t *testing.T, ctx context.Context, c *websocket.Conn, want []byte) {
	t.Helper()
	kind, data, err := c.Read(ctx)
	if err != nil || kind != websocket.MessageBinary || !bytes.Equal(data, want) {
		t.Fatalf("want binary %q, got %v %q (%v)", want, kind, data, err)
	}
}

func TestWebRTCGameRelay(t *testing.T) {
	rtc, port := listenRTC(t)
	auth := joinauth.New(joinauth.Options{})
	f := newFake(t, false)
	b := New(Config{
		WebRTC: rtc, Auth: auth, AllowedOrigins: []string{"*"},
		PacketsPerSecond: 0.001, PacketBurst: 3, MaxViolations: 1,
	}, map[string]rpcclient.Endpoint{"d1-1": f.endpoint(), "d2-1": f.endpoint()})
	mux := http.NewServeMux()
	b.Register(mux)
	s := httptest.NewServer(mux)
	defer s.Close()

	for _, id := range []string{"d1-1", "d2-1"} {
		t.Run(id, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
			defer cancel()
			if err := auth.SetPassword(id, "pw"); err != nil {
				t.Fatal(err)
			}
			query := "dxx_transport=1"
			if _, resp, err := dialURL(t, wsURL(s, id, query)); err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
				t.Fatalf("signaling without token: %v (%v)", resp, err)
			}
			token, err := auth.Issue(id)
			if err != nil {
				t.Fatal(err)
			}
			url := wsURL(s, id, query+"&token="+token)
			c, _, err := dialURL(t, url)
			if err != nil {
				t.Fatal(err)
			}
			defer c.CloseNow()
			if _, resp, err := dialURL(t, url); err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
				t.Fatalf("replayed token: %v (%v)", resp, err)
			}
			dc, received := connectRTC(t, ctx, c, port, id == "d2-1")
			pkt := make([]byte, 1024)
			pkt[0] = 16
			sendWS := func(pkt []byte) {
				t.Helper()
				if err := c.Write(ctx, websocket.MessageBinary, pkt); err != nil {
					t.Fatal(err)
				}
			}
			sendRTC := func(pkt []byte) {
				t.Helper()
				if err := dc.Send(pkt); err != nil {
					t.Fatal(err)
				}
			}
			count := f.count(FrameData)
			takeIPC := func(want []byte) Frame {
				t.Helper()
				count++
				waitFor(t, "IPC datagram", func() bool { return f.count(FrameData) == count })
				f.mu.Lock()
				defer f.mu.Unlock()
				got := f.frames[len(f.frames)-1]
				if got.Type != FrameData || !bytes.Equal(got.Payload, want) || got.IP[0] != 127 {
					t.Fatalf("unexpected frame on IPC: %+v", got)
				}
				return got
			}
			replyIPC := func(fr Frame) {
				t.Helper()
				data, err := EncodeFrame(FrameData, fr.Session, netip.MustParseAddr("127.0.0.1"), fr.Port, fr.Payload)
				if err != nil {
					t.Fatal(err)
				}
				f.mu.Lock()
				conn := f.conns[len(f.conns)-1]
				f.mu.Unlock()
				if _, err := conn.Write(data); err != nil {
					t.Fatal(err)
				}
			}
			sendRTC(pkt)
			fr := takeIPC(pkt)
			replyIPC(fr)
			select {
			case got := <-received:
				if !bytes.Equal(got, pkt) {
					t.Fatalf("unexpected DataChannel reply of %d bytes", len(got))
				}
			case <-ctx.Done():
				t.Fatal("missing DataChannel reply")
			}
			control := []byte{10, 1}
			sendWS(control)
			ctrl := takeIPC(control)
			if ctrl.Session != fr.Session {
				t.Fatal("transports used different IPC sessions")
			}
			replyIPC(ctrl)
			readBinary(t, ctx, c, control)

			if id == "d2-1" {
				oversize := append(pkt, 0)
				sendRTC(oversize)
				_, _, err := c.Read(ctx)
				if websocket.CloseStatus(err) != websocket.StatusMessageTooBig || f.count(FrameData) != count {
					t.Fatalf("oversize DataChannel packet: %v", err)
				}
				return
			}
			sendRTC(pkt)
			takeIPC(pkt)
			// The third packet exhausted the shared budget. An excess packet
			// on each transport reaches the same violation threshold.
			sendRTC(pkt)
			sendWS(control)
			_, _, err = c.Read(ctx)
			if websocket.CloseStatus(err) != websocket.StatusPolicyViolation || f.count(FrameData) != count {
				t.Fatalf("shared rate limit: %v", err)
			}
		})
		// Start the next subtest with a fresh per-IP budget.
		b.limits.mu.Lock()
		clear(b.limits.ips)
		b.limits.mu.Unlock()
	}
}

func TestShutdownClosesActiveGameSessions(t *testing.T) {
	rtc, port := listenRTC(t)
	f := newFake(t, false)
	b, s := setup(t, Config{WebRTC: rtc, AllowedOrigins: []string{"*"}}, f)
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	ws, _, err := dial(s, "d2-1", "https://play.example.com", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	signaling, _, err := dialURL(t, wsURL(s, "d2-1", "dxx_transport=1"))
	if err != nil {
		t.Fatal(err)
	}
	defer signaling.CloseNow()
	dc, _ := connectRTC(t, ctx, signaling, port, false)
	peerClosed := make(chan struct{})
	dc.OnClose(func() { close(peerClosed) })

	shutdown := make(chan error, 1)
	go func() { shutdown <- b.Shutdown(ctx) }()
	for _, c := range []*websocket.Conn{ws, signaling} {
		_, _, err := c.Read(ctx)
		if websocket.CloseStatus(err) != websocket.StatusGoingAway {
			t.Fatalf("shutdown close status = %v, want 1001", err)
		}
	}
	if err := <-shutdown; err != nil {
		t.Fatal(err)
	}
	select {
	case <-peerClosed:
	case <-ctx.Done():
		t.Fatal("gateway did not close the DataChannel")
	}
	if got := b.Connections(); got != 0 {
		t.Fatalf("connections after shutdown = %d, want 0", got)
	}
	waitFor(t, "IPC close frames", func() bool { return f.count(FrameClose) == 2 })
	if _, resp, err := dial(s, "d2-1", "https://play.example.com", nil); err == nil || resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("join after shutdown: %v (%v)", resp, err)
	}
}

func TestWebRTCUnavailableKeepsWebSocket(t *testing.T) {
	for _, scenario := range []string{"disabled", "bad offer", "ICE Lite offer", "client stops", "channel closes"} {
		t.Run(scenario, func(t *testing.T) {
			var rtc *dxxrtc.Server
			var port int
			if scenario != "disabled" {
				rtc, port = listenRTC(t)
			}
			f := newFake(t, true)
			_, s := setup(t, Config{WebRTC: rtc, AllowedOrigins: []string{"*"}}, f)
			c, _, err := dialURL(t, wsURL(s, "d2-1", "dxx_transport=1"))
			if err != nil {
				t.Fatal(err)
			}
			defer c.CloseNow()
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			switch scenario {
			case "client stops", "channel closes":
				dc, _ := connectRTC(t, ctx, c, port, false)
				if scenario == "client stops" {
					writeSignal(t, ctx, c, dxxrtc.Signal{Type: "webrtc-stop"})
				} else {
					if err := dc.Close(); err != nil {
						t.Fatal(err)
					}
					readSignal(t, ctx, c, "webrtc-stop")
				}
			case "bad offer":
				readSignal(t, ctx, c, "webrtc-ready")
				writeSignal(t, ctx, c, dxxrtc.Signal{Type: "webrtc-offer", SDP: "invalid"})
				readSignal(t, ctx, c, "webrtc-stop")
			case "ICE Lite offer":
				readSignal(t, ctx, c, "webrtc-ready")
				pc, _ := newRTCTestClient(t, true)
				offer, err := pc.CreateOffer(nil)
				if err != nil {
					t.Fatal(err)
				}
				if !strings.Contains(offer.SDP, "a=ice-lite\r\n") {
					t.Fatal("expected a valid ICE Lite offer")
				}
				writeSignal(t, ctx, c, dxxrtc.Signal{Type: "webrtc-offer", SDP: offer.SDP})
				readSignal(t, ctx, c, "webrtc-stop")
			case "disabled":
				readSignal(t, ctx, c, "transport-ready")
			}
			writeSignal(t, ctx, c, dxxrtc.Signal{Type: "ping"})
			readSignal(t, ctx, c, "pong")
			if err := c.Write(ctx, websocket.MessageBinary, []byte{16}); err != nil {
				t.Fatal(err)
			}
			readBinary(t, ctx, c, append([]byte("echo:"), 16))
			if f.count(FrameOpen) != 1 {
				t.Fatal("fallback opened a new game session")
			}
		})
	}
}

func TestWebRTCRejectsText(t *testing.T) {
	for _, tc := range []struct {
		name string
		size int
		want websocket.StatusCode
	}{
		{"text", 1024, websocket.StatusUnsupportedData},
		{"oversized text", 1025, websocket.StatusMessageTooBig},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rtc, port := listenRTC(t)
			f := newFake(t, false)
			_, s := setup(t, Config{WebRTC: rtc, AllowedOrigins: []string{"*"}}, f)
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			c, _, err := dialURL(t, wsURL(s, "d2-1", "dxx_transport=1"))
			if err != nil {
				t.Fatal(err)
			}
			defer c.CloseNow()
			dc, _ := connectRTC(t, ctx, c, port, tc.size > 1024)
			if err := dc.SendText(strings.Repeat("x", tc.size)); err != nil {
				t.Fatal(err)
			}
			_, _, err = c.Read(ctx)
			if websocket.CloseStatus(err) != tc.want || f.count(FrameData) != 0 {
				t.Fatalf("text DataChannel message: got %v, want %s", err, tc.want)
			}
		})
	}
}

func TestRTCIngressPolicyWithFullQueue(t *testing.T) {
	for _, want := range []websocket.StatusCode{websocket.StatusMessageTooBig, websocket.StatusPolicyViolation} {
		t.Run(want.String(), func(t *testing.T) {
			in := &datagramIngress{
				bucket:   &bucket{burst: 2, tokens: 2, now: time.Now},
				maxFrame: 1024, maxViolations: 1,
				rtc: make(chan []byte, 1), failed: make(chan websocket.CloseError, 1),
			}
			pkt := []byte{16}
			in.receiveRTC(pkt, false) // fills queue and uses one token
			in.receiveRTC(pkt, false) // queue drop still consumes the other token
			if want == websocket.StatusMessageTooBig {
				in.receiveRTC(make([]byte, 1025), false)
			} else {
				in.receiveRTC(pkt, false) // first rate violation
				select {
				case failure := <-in.failed:
					t.Fatalf("closed on the first violation: %v", failure)
				default:
				}
				if in.allow(pkt) { // WebSocket exhausts the same violation allowance
					t.Fatal("WebSocket packet exceeded the shared budget")
				}
			}
			select {
			case failure := <-in.failed:
				if failure.Code != want {
					t.Fatalf("got %v, want %s", failure, want)
				}
			default:
				t.Fatal("full queue suppressed the policy close")
			}
			if len(in.rtc) != 1 {
				t.Fatal("expected only the first datagram in the queue")
			}
		})
	}
}

// Bind through httptest's loopback listener and stop socket writes on demand
// so the backpressure test does not depend on the host's TCP buffer size.
type pausedWrites struct {
	net.Listener
	pause, release chan struct{}
	blocked        chan struct{}
	once           sync.Once
}

func (p *pausedWrites) Accept() (net.Conn, error) {
	conn, err := p.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return &pausedWriteConn{Conn: conn, gate: p}, nil
}

type pausedWriteConn struct {
	net.Conn
	gate *pausedWrites
}

func (c *pausedWriteConn) Write(data []byte) (int, error) {
	select {
	case <-c.gate.pause:
		c.gate.once.Do(func() { close(c.gate.blocked) })
		<-c.gate.release
	default:
	}
	return c.Conn.Write(data)
}

func withPausedWrites(t *testing.T, b *Bridge) (*httptest.Server, *pausedWrites, func()) {
	t.Helper()
	mux := http.NewServeMux()
	b.Register(mux)
	server := httptest.NewUnstartedServer(mux)
	gate := &pausedWrites{
		Listener: server.Listener, pause: make(chan struct{}),
		blocked: make(chan struct{}), release: make(chan struct{}),
	}
	server.Listener = gate
	server.Start()
	t.Cleanup(server.Close)
	resume := sync.OnceFunc(func() { close(gate.release) })
	t.Cleanup(resume)
	return server, gate, resume
}

func TestWebRTCRelayWhileWebSocketWriteBlocked(t *testing.T) {
	rtc, port := listenRTC(t)
	f := newFake(t, false)
	b := New(Config{WebRTC: rtc, AllowedOrigins: []string{"*"}},
		map[string]rpcclient.Endpoint{"d2-1": f.endpoint()})
	server, gate, resume := withPausedWrites(t, b)

	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	c, _, err := dialURL(t, wsURL(server, "d2-1", "dxx_transport=1"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	dc, received := connectRTC(t, ctx, c, port, false)
	fr, ok := f.first(FrameOpen)
	if !ok {
		t.Fatal("expected an IPC session")
	}
	game := b.link("d2-1")
	reply := func(pkt []byte) {
		game.dispatch(Frame{Type: FrameData, Session: fr.Session, Payload: pkt})
	}
	close(gate.pause)
	reply([]byte{10, 1})
	select {
	case <-gate.blocked:
	case <-ctx.Done():
		t.Fatal("WebSocket write did not block")
	}

	reply([]byte{10, 2})
	pkt := []byte{16, 3}
	if err := dc.Send(pkt); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "DataChannel datagram on IPC while WebSocket is blocked", func() bool {
		got, ok := f.first(FrameData)
		return ok && bytes.Equal(got.Payload, pkt)
	})
	reply(pkt)
	select {
	case got := <-received:
		if !bytes.Equal(got, pkt) {
			t.Fatalf("DataChannel reply = %v, want %v", got, pkt)
		}
	case <-ctx.Done():
		t.Fatal("DataChannel reply stalled behind WebSocket write")
	}
	resume()
	readBinary(t, ctx, c, []byte{10, 1})
	readBinary(t, ctx, c, []byte{10, 2})
}

func TestWebSocketFallbackSurvivesUpdateBurstWhileWriteBlocked(t *testing.T) {
	f := newFake(t, true)
	b := New(Config{AllowedOrigins: []string{"*"}}, map[string]rpcclient.Endpoint{"d2-1": f.endpoint()})
	server, gate, resume := withPausedWrites(t, b)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	c, _, err := dialURL(t, wsURL(server, "d2-1", "dxx_transport=1"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	readSignal(t, ctx, c, "transport-ready")

	game := b.link("d2-1")
	fr, ok := f.first(FrameOpen)
	if !ok {
		t.Fatal("expected an IPC session")
	}
	game.mu.Lock()
	s := game.sessions[fr.Session]
	game.mu.Unlock()
	close(gate.pause)
	reliable := []byte{10, 1}
	s.out <- reliable
	select {
	case <-gate.blocked:
	case <-ctx.Done():
		t.Fatal("WebSocket write did not block")
	}
	// Backpressure the writer with more updates than both queues can hold.
	// Feed the relay directly so IPC dispatch drops cannot mask saturation.
	update := []byte{16, 2}
	for range 256 {
		select {
		case s.out <- update:
		case <-ctx.Done():
			t.Fatal("WebSocket fallback stopped draining updates")
		}
	}
	nextReliable := []byte{10, 3}
	s.out <- nextReliable
	waitFor(t, "relay to drain burst while write is paused", func() bool { return len(s.out) == 0 })
	resume()

	readBinary(t, ctx, c, reliable)
	for {
		kind, pkt, err := c.Read(ctx)
		if err != nil || kind != websocket.MessageBinary {
			t.Fatalf("fallback session closed while draining burst: %v", err)
		}
		if bytes.Equal(pkt, nextReliable) {
			break
		}
		if !bytes.Equal(pkt, update) {
			t.Fatalf("unexpected queued packet: %v", pkt)
		}
	}
	writeSignal(t, ctx, c, dxxrtc.Signal{Type: "ping"})
	readSignal(t, ctx, c, "pong")
	if err := c.Write(ctx, websocket.MessageBinary, nextReliable); err != nil {
		t.Fatal(err)
	}
	readBinary(t, ctx, c, append([]byte("echo:"), nextReliable...))
	if f.count(FrameOpen) != 1 {
		t.Fatal("fallback opened a new game session")
	}
}
