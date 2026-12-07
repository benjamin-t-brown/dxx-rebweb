// Package bridge carries binary WebSocket datagrams between browsers and the
// dxx-dedicated gateway IPC socket.
//
// Each WebSocket message is one game datagram.  The bridge wraps it in an IPC
// frame that names a gateway-assigned session and the client's verified IP so
// dxx-dedicated applies bans and rate limits to the real address.
package bridge

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"path"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/dxx-rebirth/dxx-gateway/internal/joinauth"
	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
)

// Config controls bridge limits and policy.  Zero values pick safe defaults.
type Config struct {
	// AllowedOrigins lists host patterns (path.Match syntax, e.g. "play.example.com",
	// "*.example.com:8080") or full origins.  "*" allows any origin.  The
	// request's own Host is always allowed (same-origin).
	AllowedOrigins []string
	// AllowEmptyOrigin admits clients that send no Origin header (non-browser
	// clients).  Browsers always send one.
	AllowEmptyOrigin bool

	MaxConns         int           // total concurrent WebSockets (default 512)
	MaxConnsPerIP    int           // per client IP (default 8)
	MaxFrame         int           // max datagram bytes per message (default 1024)
	PacketsPerSecond float64       // sustained per-IP datagram rate (default 200)
	PacketBurst      int           // per-IP burst (default 400)
	MaxViolations    int           // rate-limited drops before disconnect (default 500)
	IdleTimeout      time.Duration // no datagram from client (default 5m)
	DialTimeout      time.Duration // connecting to dxx-dedicated IPC (default 2s)

	// TrustedProxies are peers whose X-Forwarded-For header is believed.
	TrustedProxies []netip.Prefix

	// Auth gates servers that have a join password: their WebSocket must carry
	// a live, unspent ?token= minted for that server.  Nil admits everyone.
	Auth *joinauth.Store

	Now func() time.Time // test hook
}

func (c *Config) defaults() {
	if c.MaxConns <= 0 {
		c.MaxConns = 512
	}
	if c.MaxConnsPerIP <= 0 {
		c.MaxConnsPerIP = 8
	}
	if c.MaxFrame <= 0 || c.MaxFrame > MaxIPCPayload {
		c.MaxFrame = 1024
	}
	if c.PacketsPerSecond <= 0 {
		c.PacketsPerSecond = 200
	}
	if c.PacketBurst <= 0 {
		c.PacketBurst = 400
	}
	if c.MaxViolations <= 0 {
		c.MaxViolations = 500
	}
	if c.IdleTimeout <= 0 {
		c.IdleTimeout = 5 * time.Minute
	}
	if c.DialTimeout <= 0 {
		c.DialTimeout = 2 * time.Second
	}
	if c.Now == nil {
		c.Now = time.Now
	}
}

// Bridge serves /ws/game/{server_id}.  Servers may be added and removed while
// it serves connections.
type Bridge struct {
	cfg    Config
	limits *ipLimiter
	total  atomic.Int64

	mu    sync.RWMutex
	links map[string]*link
}

// New creates a bridge for the given server id -> IPC endpoint map.
func New(cfg Config, targets map[string]rpcclient.Endpoint) *Bridge {
	cfg.defaults()
	b := &Bridge{cfg: cfg, links: map[string]*link{}, limits: newIPLimiter(cfg)}
	for id, ep := range targets {
		b.links[id] = &link{b: b, id: id, ep: ep, sessions: map[uint32]*session{}}
	}
	return b
}

// AddServer makes /ws/game/{id} route to the IPC socket ep.  The id must be
// unused.  The IPC connection itself is dialled lazily on the first join.
func (b *Bridge) AddServer(id string, ep rpcclient.Endpoint) error {
	if _, _, err := ep.Parse(); err != nil {
		return err
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if _, dup := b.links[id]; dup {
		return errors.New("bridge: server " + id + " already routed")
	}
	b.links[id] = &link{b: b, id: id, ep: ep, sessions: map[uint32]*session{}}
	return nil
}

// RemoveServer stops routing to id and ends every session riding on it.
// Unknown ids are ignored.
func (b *Bridge) RemoveServer(id string) {
	b.mu.Lock()
	l := b.links[id]
	delete(b.links, id)
	b.mu.Unlock()
	if l != nil {
		l.close()
	}
}

func (b *Bridge) link(id string) *link {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.links[id]
}

// Register mounts the WebSocket endpoint on mux.
func (b *Bridge) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /ws/game/{server_id}", b.handleWS)
}

// Connections returns the number of open WebSocket sessions.
func (b *Bridge) Connections() int { return int(b.total.Load()) }

// ServerConnections reports the live WebSocket sessions for one server.
func (b *Bridge) ServerConnections(id string) int {
	l := b.link(id)
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.sessions)
}

// OriginAllowed applies the bridge's Origin rule to a WebSocket upgrade.  The
// staging lobby socket uses the same rule as the game socket.
func (b *Bridge) OriginAllowed(r *http.Request) bool { return b.originAllowed(r) }

func (b *Bridge) originAllowed(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return b.cfg.AllowEmptyOrigin
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	if strings.EqualFold(u.Host, r.Host) {
		return true
	}
	for _, p := range b.cfg.AllowedOrigins {
		if p == "*" || strings.EqualFold(p, origin) {
			return true
		}
		if ok, _ := path.Match(strings.ToLower(p), strings.ToLower(u.Host)); ok {
			return true
		}
	}
	return false
}

// ClientIP determines the client address, honouring X-Forwarded-For only when
// the direct peer is a trusted proxy.
func (b *Bridge) ClientIP(r *http.Request) (netip.Addr, bool) {
	ap, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil {
		return netip.Addr{}, false
	}
	peer := ap.Addr().Unmap()
	if !b.trusted(peer) {
		return peer, true
	}
	hops := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
	for i := len(hops) - 1; i >= 0; i-- {
		a, err := netip.ParseAddr(strings.TrimSpace(hops[i]))
		if err != nil {
			return netip.Addr{}, false
		}
		a = a.Unmap()
		if !b.trusted(a) {
			return a, true
		}
	}
	return peer, true
}

func (b *Bridge) trusted(a netip.Addr) bool {
	for _, p := range b.cfg.TrustedProxies {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

func (b *Bridge) handleWS(w http.ResponseWriter, r *http.Request) {
	l := b.link(r.PathValue("server_id"))
	if l == nil {
		http.NotFound(w, r)
		return
	}
	if !b.originAllowed(r) {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	ip, ok := b.ClientIP(r)
	if !ok {
		http.Error(w, "bad client address", http.StatusBadRequest)
		return
	}
	if b.total.Add(1) > int64(b.cfg.MaxConns) {
		b.total.Add(-1)
		http.Error(w, "server busy", http.StatusServiceUnavailable)
		return
	}
	defer b.total.Add(-1)
	bucket, release, ok := b.limits.acquire(ip)
	if !ok {
		http.Error(w, "too many connections from your address", http.StatusTooManyRequests)
		return
	}
	defer release()

	// The token is spent here, before the upgrade, so a replay never gets a
	// second session even if the attach below fails.
	if b.cfg.Auth != nil && b.cfg.Auth.Required(l.id) && !b.cfg.Auth.Consume(l.id, r.URL.Query().Get("token")) {
		http.Error(w, "join token missing, invalid, expired or already used", http.StatusForbidden)
		return
	}

	s := &session{ip: ip, out: make(chan []byte, 64), done: make(chan struct{})}
	if err := l.attach(r.Context(), s); err != nil {
		log.Printf("bridge: %s: attach: %v", l.id, err)
		http.Error(w, "game server unavailable", http.StatusServiceUnavailable)
		return
	}
	defer l.detach(s)

	// The origin was verified above, so the library's own (host-only) check
	// is redundant.
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
		CompressionMode:    websocket.CompressionDisabled,
	})
	if err != nil {
		return
	}
	defer c.CloseNow()
	c.SetReadLimit(int64(b.cfg.MaxFrame))

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	go func() { // session ended from the server side
		select {
		case <-s.done:
			c.Close(websocket.StatusGoingAway, "session closed")
			cancel()
		case <-ctx.Done():
		}
	}()
	go func() { // server -> client datagrams
		for {
			select {
			case pkt := <-s.out:
				wctx, wcancel := context.WithTimeout(ctx, 5*time.Second)
				err := c.Write(wctx, websocket.MessageBinary, pkt)
				wcancel()
				if err != nil {
					cancel()
					return
				}
			case <-ctx.Done():
				return
			}
		}
	}()

	violations := 0
	for {
		rctx, rcancel := context.WithTimeout(ctx, b.cfg.IdleTimeout)
		typ, data, err := c.Read(rctx)
		rcancel()
		if err != nil {
			return
		}
		if typ != websocket.MessageBinary {
			c.Close(websocket.StatusUnsupportedData, "binary frames only")
			return
		}
		if len(data) == 0 {
			continue
		}
		if !bucket.allow() {
			if violations++; violations > b.cfg.MaxViolations {
				c.Close(websocket.StatusPolicyViolation, "rate limit exceeded")
				return
			}
			continue
		}
		frame, err := EncodeFrame(FrameData, s.id, ip, s.port, data)
		if err != nil {
			continue
		}
		if err := l.send(frame); err != nil {
			c.Close(websocket.StatusInternalError, "game server unavailable")
			return
		}
	}
}

// session is one browser connection.
type session struct {
	id   uint32
	port uint16
	ip   netip.Addr
	out  chan []byte
	done chan struct{}
	once sync.Once
}

func (s *session) kill() { s.once.Do(func() { close(s.done) }) }

// link is the (lazily established) IPC connection to one dxx-dedicated.
type link struct {
	b  *Bridge
	id string
	ep rpcclient.Endpoint

	mu       sync.Mutex
	closed   bool // set by close; a removed server accepts no new sessions
	conn     net.Conn
	sessions map[uint32]*session
	next     uint32

	wmu sync.Mutex
}

var errNoLink = errors.New("bridge: no IPC connection")

func (l *link) attach(ctx context.Context, s *session) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return errNoLink
	}
	if l.conn == nil {
		conn, err := rpcclient.Dial(ctx, l.ep, l.b.cfg.DialTimeout)
		if err != nil {
			return err
		}
		l.conn = conn
		go l.readLoop(conn)
	}
	for {
		l.next++
		if _, used := l.sessions[l.next]; l.next != 0 && !used {
			break
		}
	}
	s.id = l.next
	s.port = uint16(1024 + s.id%64000)
	l.sessions[s.id] = s
	conn := l.conn
	frame, _ := EncodeFrame(FrameOpen, s.id, s.ip, s.port, nil)
	if err := l.writeLocked(conn, frame); err != nil {
		delete(l.sessions, s.id)
		l.dropLocked(conn)
		return err
	}
	return nil
}

func (l *link) detach(s *session) {
	l.mu.Lock()
	_, live := l.sessions[s.id]
	delete(l.sessions, s.id)
	conn := l.conn
	l.mu.Unlock()
	s.kill()
	if live && conn != nil {
		if frame, err := EncodeFrame(FrameClose, s.id, s.ip, s.port, nil); err == nil {
			_ = l.write(conn, frame)
		}
	}
}

func (l *link) send(frame []byte) error {
	l.mu.Lock()
	conn := l.conn
	l.mu.Unlock()
	if conn == nil {
		return errNoLink
	}
	return l.write(conn, frame)
}

func (l *link) write(conn net.Conn, frame []byte) error {
	err := l.writeLocked(conn, frame)
	if err != nil {
		l.mu.Lock()
		l.dropLocked(conn)
		l.mu.Unlock()
	}
	return err
}

// writeLocked writes one frame without dropping the link on failure; it only
// takes wmu, so callers may hold l.mu.
func (l *link) writeLocked(conn net.Conn, frame []byte) error {
	l.wmu.Lock()
	defer l.wmu.Unlock()
	_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
	_, err := conn.Write(frame)
	return err
}

// close drops the IPC connection and every session on it.
func (l *link) close() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.closed = true
	if l.conn != nil {
		l.dropLocked(l.conn)
	}
}

// dropLocked tears down conn and every session riding on it.  l.mu is held.
func (l *link) dropLocked(conn net.Conn) {
	if l.conn != conn {
		return
	}
	l.conn = nil
	_ = conn.Close()
	for id, s := range l.sessions {
		delete(l.sessions, id)
		s.kill()
	}
}

func (l *link) readLoop(conn net.Conn) {
	buf := make([]byte, 0, 4*maxFrameSize)
	tmp := make([]byte, 4096)
	for {
		n, err := conn.Read(tmp)
		if n > 0 {
			buf = append(buf, tmp[:n]...)
			for {
				f, used, derr := Decode(buf)
				if derr != nil {
					err = derr
					break
				}
				if used == 0 {
					break
				}
				l.dispatch(f)
				buf = buf[:copy(buf, buf[used:])]
			}
		}
		if err != nil {
			l.mu.Lock()
			l.dropLocked(conn)
			l.mu.Unlock()
			return
		}
	}
}

func (l *link) dispatch(f Frame) {
	l.mu.Lock()
	s := l.sessions[f.Session]
	l.mu.Unlock()
	if s == nil {
		return
	}
	switch f.Type {
	case FrameData:
		pkt := append([]byte(nil), f.Payload...)
		select {
		case s.out <- pkt:
		default: // client not draining: drop like a congested UDP path
		}
	case FrameClose:
		s.kill()
	}
}
