package bridge

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
)

// fakeDedicated plays the dxx-dedicated IPC listener: it records frames and
// echoes data frames back to their session.
type fakeDedicated struct {
	l      net.Listener
	mu     sync.Mutex
	frames []Frame
	conns  []net.Conn
	echo   bool
}

func newFake(t *testing.T, echo bool) *fakeDedicated {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeDedicated{l: l, echo: echo}
	t.Cleanup(func() { l.Close(); f.closeConns() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			f.mu.Lock()
			f.conns = append(f.conns, c)
			f.mu.Unlock()
			go f.serve(c)
		}
	}()
	return f
}

func (f *fakeDedicated) closeConns() {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.conns {
		c.Close()
	}
}

func (f *fakeDedicated) endpoint() rpcclient.Endpoint { return rpcclient.Endpoint(f.l.Addr().String()) }

func (f *fakeDedicated) serve(c net.Conn) {
	var buf []byte
	tmp := make([]byte, 4096)
	for {
		n, err := c.Read(tmp)
		if err != nil {
			return
		}
		buf = append(buf, tmp[:n]...)
		for {
			fr, used, derr := Decode(buf)
			if derr != nil || used == 0 {
				break
			}
			fr.Payload = append([]byte(nil), fr.Payload...)
			f.mu.Lock()
			f.frames = append(f.frames, fr)
			f.mu.Unlock()
			if f.echo && fr.Type == FrameData {
				out, _ := EncodeFrame(FrameData, fr.Session, netip.AddrFrom4([4]byte{fr.IP[0], fr.IP[1], fr.IP[2], fr.IP[3]}), fr.Port, append([]byte("echo:"), fr.Payload...))
				_, _ = c.Write(out)
			}
			buf = buf[:copy(buf, buf[used:])]
		}
	}
}

func (f *fakeDedicated) count(typ byte) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, fr := range f.frames {
		if fr.Type == typ {
			n++
		}
	}
	return n
}

func (f *fakeDedicated) first(typ byte) (Frame, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, fr := range f.frames {
		if fr.Type == typ {
			return fr, true
		}
	}
	return Frame{}, false
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func setup(t *testing.T, cfg Config, f *fakeDedicated) (*Bridge, *httptest.Server) {
	b := New(cfg, map[string]rpcclient.Endpoint{"d2-1": f.endpoint(), "down": "127.0.0.1:1"})
	mux := http.NewServeMux()
	b.Register(mux)
	s := httptest.NewServer(mux)
	t.Cleanup(s.Close)
	return b, s
}

func dial(s *httptest.Server, id, origin string, hdr http.Header) (*websocket.Conn, *http.Response, error) {
	if hdr == nil {
		hdr = http.Header{}
	}
	if origin != "" {
		hdr.Set("Origin", origin)
	}
	url := "ws" + strings.TrimPrefix(s.URL, "http") + "/ws/game/" + id
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: hdr})
}

func TestEchoRoundTripAndFrames(t *testing.T) {
	f := newFake(t, true)
	b, s := setup(t, Config{AllowedOrigins: []string{"play.example.com"}}, f)
	c, _, err := dial(s, "d2-1", "https://play.example.com", nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := c.Write(ctx, websocket.MessageBinary, []byte("hello")); err != nil {
		t.Fatal(err)
	}
	rctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	typ, data, err := c.Read(rctx)
	if err != nil || typ != websocket.MessageBinary || string(data) != "echo:hello" {
		t.Fatalf("got %v %q %v", typ, data, err)
	}
	open, ok := f.first(FrameOpen)
	if !ok || open.Family != FamilyIPv4 || open.IP[0] != 127 || open.IP[3] != 1 {
		t.Fatalf("bad open frame: %+v", open)
	}
	if d, _ := f.first(FrameData); d.Session != open.Session || string(d.Payload) != "hello" || d.IP != open.IP {
		t.Fatalf("bad data frame: %+v", d)
	}
	if b.Connections() != 1 {
		t.Fatalf("connections=%d", b.Connections())
	}
	c.Close(websocket.StatusNormalClosure, "")
	waitFor(t, "close frame", func() bool { return f.count(FrameClose) == 1 })
	waitFor(t, "connections to drain", func() bool { return b.Connections() == 0 })
}

func TestForwardedIPOnlyFromTrustedProxy(t *testing.T) {
	for _, trusted := range []bool{true, false} {
		f := newFake(t, false)
		cfg := Config{}
		if trusted {
			cfg.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}
		}
		_, s := setup(t, cfg, f)
		hdr := http.Header{}
		hdr.Set("X-Forwarded-For", "203.0.113.9, 127.0.0.1")
		host := strings.TrimPrefix(s.URL, "http://")
		c, _, err := dial(s, "d2-1", "http://"+host, hdr)
		if err != nil {
			t.Fatal(err)
		}
		waitFor(t, "open", func() bool { return f.count(FrameOpen) == 1 })
		open, _ := f.first(FrameOpen)
		got := netip.AddrFrom4([4]byte{open.IP[0], open.IP[1], open.IP[2], open.IP[3]})
		want := "127.0.0.1"
		if trusted {
			want = "203.0.113.9"
		}
		if got.String() != want {
			t.Errorf("trusted=%v: client ip %s want %s", trusted, got, want)
		}
		c.CloseNow()
	}
}

func TestClientIPBehindHostProxy(t *testing.T) {
	b := New(Config{TrustedProxies: []netip.Prefix{
		netip.MustParsePrefix("172.31.10.1/32"),
		netip.MustParsePrefix("192.0.2.2/32"),
	}}, nil)
	const gateway = "172.31.10.1:52310"
	for _, tt := range []struct {
		name string
		peer string
		xff  []string
		want string
	}{
		{"host Caddy", gateway, []string{"203.0.113.9"}, "203.0.113.9"},
		{"spoofed prefix and trusted suffix", gateway, []string{"198.51.100.8", "203.0.113.9, 192.0.2.2"}, "203.0.113.9"},
		{"malformed spoofed prefix", gateway, []string{"bogus, ::ffff:203.0.113.9"}, "203.0.113.9"},
		{"untrusted direct peer", "198.51.100.3:52310", []string{"203.0.113.9"}, "198.51.100.3"},
		{"missing header", gateway, nil, "172.31.10.1"},
		{"malformed rightmost hop", gateway, []string{"198.51.100.8, bogus"}, "172.31.10.1"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequest("GET", "/", nil)
			req.RemoteAddr = tt.peer
			for _, value := range tt.xff {
				req.Header.Add("X-Forwarded-For", value)
			}
			ip, ok := b.ClientIP(req)
			if !ok || ip.String() != tt.want {
				t.Fatalf("ClientIP = %v, %t; want %s", ip, ok, tt.want)
			}
		})
	}
}

func TestOriginChecks(t *testing.T) {
	f := newFake(t, false)
	_, s := setup(t, Config{AllowedOrigins: []string{"*.example.com", "https://exact.test"}}, f)
	cases := []struct {
		origin string
		ok     bool
	}{
		{"https://a.example.com", true},
		{"https://exact.test", true},
		{"http://" + strings.TrimPrefix(s.URL, "http://"), true}, // same origin
		{"https://evil.test", false},
		{"https://example.com.evil.test", false},
		{"null", false},
		{"", false}, // no Origin header
		{"ftp://a.example.com", false},
	}
	for _, tc := range cases {
		c, resp, err := dial(s, "d2-1", tc.origin, nil)
		if tc.ok && err != nil {
			t.Errorf("origin %q rejected: %v", tc.origin, err)
		}
		if !tc.ok {
			if err == nil {
				t.Errorf("origin %q accepted", tc.origin)
			} else if resp == nil || resp.StatusCode != http.StatusForbidden {
				t.Errorf("origin %q: want 403, got %v", tc.origin, resp)
			}
		}
		if c != nil {
			c.CloseNow()
		}
	}
	// AllowEmptyOrigin admits native clients.
	_, s2 := setup(t, Config{AllowEmptyOrigin: true}, f)
	c, _, err := dial(s2, "d2-1", "", nil)
	if err != nil {
		t.Fatalf("empty origin with AllowEmptyOrigin: %v", err)
	}
	c.CloseNow()
}

func TestUnknownAndUnreachableServer(t *testing.T) {
	f := newFake(t, false)
	_, s := setup(t, Config{AllowedOrigins: []string{"*"}}, f)
	if _, resp, err := dial(s, "nope", "https://x.test", nil); err == nil || resp.StatusCode != 404 {
		t.Fatalf("unknown server: %v %v", resp, err)
	}
	if _, resp, err := dial(s, "down", "https://x.test", nil); err == nil || resp.StatusCode != 503 {
		t.Fatalf("unreachable server: %v %v", resp, err)
	}
}

func TestFrameSizeLimit(t *testing.T) {
	f := newFake(t, false)
	_, s := setup(t, Config{AllowedOrigins: []string{"*"}}, f)
	c, _, err := dial(s, "d2-1", "https://x.test", nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := c.Write(ctx, websocket.MessageBinary, make([]byte, 1024)); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "1024-byte datagram forwarded", func() bool { return f.count(FrameData) == 1 })
	_ = c.Write(ctx, websocket.MessageBinary, make([]byte, 1025))
	rctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_, _, err = c.Read(rctx)
	if websocket.CloseStatus(err) != websocket.StatusMessageTooBig {
		t.Fatalf("want StatusMessageTooBig, got %v", err)
	}
	time.Sleep(50 * time.Millisecond)
	if f.count(FrameData) != 1 {
		t.Fatalf("oversize datagram forwarded")
	}
}

func TestTextFramesRejected(t *testing.T) {
	f := newFake(t, false)
	_, s := setup(t, Config{AllowedOrigins: []string{"*"}}, f)
	c, _, err := dial(s, "d2-1", "https://x.test", nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = c.Write(context.Background(), websocket.MessageText, []byte("hi"))
	rctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, _, err = c.Read(rctx)
	if websocket.CloseStatus(err) != websocket.StatusUnsupportedData {
		t.Fatalf("want StatusUnsupportedData, got %v", err)
	}
	if f.count(FrameData) != 0 {
		t.Fatal("text frame forwarded")
	}
}

func TestPerIPConnectionLimit(t *testing.T) {
	f := newFake(t, false)
	_, s := setup(t, Config{AllowedOrigins: []string{"*"}, MaxConnsPerIP: 2}, f)
	var conns []*websocket.Conn
	for i := 0; i < 2; i++ {
		c, _, err := dial(s, "d2-1", "https://x.test", nil)
		if err != nil {
			t.Fatal(err)
		}
		conns = append(conns, c)
	}
	if _, resp, err := dial(s, "d2-1", "https://x.test", nil); err == nil || resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("third conn: %v %v", resp, err)
	}
	conns[0].Close(websocket.StatusNormalClosure, "")
	waitFor(t, "slot freed", func() bool {
		c, _, err := dial(s, "d2-1", "https://x.test", nil)
		if err == nil {
			conns = append(conns, c)
		}
		return err == nil
	})
	for _, c := range conns {
		c.CloseNow()
	}
}

func TestGlobalConnectionLimit(t *testing.T) {
	f := newFake(t, false)
	_, s := setup(t, Config{AllowedOrigins: []string{"*"}, MaxConns: 1}, f)
	c, _, err := dial(s, "d2-1", "https://x.test", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	if _, resp, err := dial(s, "d2-1", "https://x.test", nil); err == nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("over global limit: %v %v", resp, err)
	}
}

func TestPacketRateLimit(t *testing.T) {
	f := newFake(t, false)
	_, s := setup(t, Config{AllowedOrigins: []string{"*"}, PacketsPerSecond: 0.001, PacketBurst: 5, MaxViolations: 1000}, f)
	c, _, err := dial(s, "d2-1", "https://x.test", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	for i := 0; i < 30; i++ {
		if err := c.Write(context.Background(), websocket.MessageBinary, []byte{byte(i)}); err != nil {
			t.Fatal(err)
		}
	}
	waitFor(t, "burst forwarded", func() bool { return f.count(FrameData) >= 5 })
	time.Sleep(150 * time.Millisecond)
	if n := f.count(FrameData); n != 5 {
		t.Fatalf("forwarded %d datagrams, want exactly the burst of 5", n)
	}
}

func TestRateLimitViolationsDisconnect(t *testing.T) {
	f := newFake(t, false)
	_, s := setup(t, Config{AllowedOrigins: []string{"*"}, PacketsPerSecond: 0.001, PacketBurst: 1, MaxViolations: 3}, f)
	c, _, err := dial(s, "d2-1", "https://x.test", nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 10; i++ {
		_ = c.Write(context.Background(), websocket.MessageBinary, []byte{1})
	}
	rctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, _, err = c.Read(rctx)
	if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("want policy violation, got %v", err)
	}
}

func TestBucketRefill(t *testing.T) {
	now := time.Unix(1000, 0)
	b := &bucket{rate: 10, burst: 2, tokens: 2, last: now, now: func() time.Time { return now }}
	if !b.allow() || !b.allow() || b.allow() {
		t.Fatal("burst of 2 expected")
	}
	now = now.Add(100 * time.Millisecond) // +1 token
	if !b.allow() || b.allow() {
		t.Fatal("one token should have refilled")
	}
	now = now.Add(time.Hour)
	if !b.allow() || !b.allow() || b.allow() {
		t.Fatal("refill must cap at burst")
	}
}

func TestLimiterKeepsBudgetAcrossReconnect(t *testing.T) {
	now := time.Unix(1000, 0)
	cfg := Config{MaxConnsPerIP: 1, PacketsPerSecond: 1, PacketBurst: 1, Now: func() time.Time { return now }}
	cfg.defaults()
	l := newIPLimiter(cfg)
	ip := netip.MustParseAddr("192.0.2.1")
	b, rel, ok := l.acquire(ip)
	if !ok || !b.allow() || b.allow() {
		t.Fatal("first connection")
	}
	rel()
	b2, rel2, ok := l.acquire(ip)
	if !ok || b2.allow() {
		t.Fatal("budget must persist across reconnect")
	}
	rel2()
	now = now.Add(2 * time.Minute)
	if _, rel3, ok := l.acquire(netip.MustParseAddr("192.0.2.2")); !ok {
		t.Fatal("other ip")
	} else {
		rel3()
	}
	if len(l.ips) != 1 {
		t.Fatalf("idle entries should be swept, have %d", len(l.ips))
	}
}

func TestServerClosesSession(t *testing.T) {
	f := newFake(t, false)
	b, s := setup(t, Config{AllowedOrigins: []string{"*"}}, f)
	c, _, err := dial(s, "d2-1", "https://x.test", nil)
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "open", func() bool { return f.count(FrameOpen) == 1 })
	open, _ := f.first(FrameOpen)
	f.mu.Lock()
	conn := f.conns[0]
	f.mu.Unlock()
	out, _ := EncodeFrame(FrameClose, open.Session, netip.MustParseAddr("127.0.0.1"), open.Port, nil)
	_, _ = conn.Write(out)
	rctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if _, _, err := c.Read(rctx); err == nil {
		t.Fatal("expected close")
	}
	waitFor(t, "drain", func() bool { return b.Connections() == 0 })
}

func TestFrameCodec(t *testing.T) {
	ip := netip.MustParseAddr("2001:db8::7")
	b, err := EncodeFrame(FrameData, 0xdeadbeef, ip, 4242, []byte("xyz"))
	if err != nil {
		t.Fatal(err)
	}
	// split delivery
	if _, n, err := Decode(b[:10]); n != 0 || err != nil {
		t.Fatalf("partial: %d %v", n, err)
	}
	fr, n, err := Decode(append(b, 9, 9))
	if err != nil || n != len(b) || fr.Session != 0xdeadbeef || fr.Port != 4242 || fr.Family != FamilyIPv6 || string(fr.Payload) != "xyz" {
		t.Fatalf("decode: %+v %d %v", fr, n, err)
	}
	if fr.IP != ip.As16() {
		t.Fatal("ip mismatch")
	}
	b4, _ := EncodeFrame(FrameOpen, 1, netip.MustParseAddr("::ffff:10.1.2.3"), 7, nil)
	if f4, _, _ := Decode(b4); f4.Family != FamilyIPv4 || f4.IP[0] != 10 || f4.IP[3] != 3 {
		t.Fatalf("mapped v4: %+v", f4)
	}
	if _, err := EncodeFrame(FrameData, 1, ip, 1, make([]byte, MaxIPCPayload+1)); err == nil {
		t.Fatal("oversize payload accepted")
	}
	if _, err := EncodeFrame(FrameOpen, 1, ip, 1, []byte{1}); err == nil {
		t.Fatal("open with payload accepted")
	}
	bad := [][]byte{
		{0xff, 0xff, 1},          // absurd length
		{5, 0, 1, 1, 0, 0, 0, 0}, // length below header
		append([]byte{40, 0, 9, 1}, make([]byte, 38)...), // bad type
		append([]byte{40, 0, 1, 7}, make([]byte, 38)...), // bad family
	}
	for i, x := range bad {
		if _, _, err := Decode(x); err == nil {
			t.Errorf("case %d: expected corrupt", i)
		}
	}
}

// The ipc wire layout must match common/main/net_transport.h byte for byte.
func TestFrameWireLayout(t *testing.T) {
	b, _ := EncodeFrame(FrameData, 0x01020304, netip.MustParseAddr("1.2.3.4"), 0x0a0b, []byte{0xaa})
	want := []byte{41, 0, 1, 1, 4, 3, 2, 1, 1, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x0b, 0x0a,
		0, 0, 0, 0, 0, 0, 0, 0, // identity
		0, 0, 0, 0, 0, 0, 0, 0, // account
		0xaa}
	if string(b) != string(want) {
		t.Fatalf("layout:\n got %v\nwant %v", b, want)
	}
}

func TestClientIdentityPrefersVerifiedAccount(t *testing.T) {
	sessOnly, sessAccount := clientIdentity("session-abc", "")
	if sessOnly == 0 || sessAccount != 0 {
		t.Fatalf("session identity: %s account %d", identityHex(sessOnly), sessAccount)
	}
	signedIn, accountID := clientIdentity("session-abc", "discord-42")
	if signedIn == 0 || accountID == 0 || accountID == signedIn {
		t.Fatalf("signed-in identity: %s account %d", identityHex(signedIn), accountID)
	}
	// The session half stays stable when the player signs in or out.
	if signedIn != sessOnly {
		t.Fatal("signing in changed the session identity")
	}
	// An account with no browser session is still a usable identity.
	accountOnly, accountOnlyID := clientIdentity("", "discord-42")
	if accountOnly == 0 || accountOnly != accountOnlyID {
		t.Fatalf("account-only identity: %s account %d", identityHex(accountOnly), accountOnlyID)
	}
	if a, b := clientIdentity("", ""); a != 0 || b != 0 {
		t.Fatalf("anonymous identity: %d %d", a, b)
	}
	// The same source of identity is stable across reconnects.
	same, _ := clientIdentity("session-abc", "")
	if same != sessOnly {
		t.Fatal("session identity is not stable")
	}
}

func TestFrameCarriesRejoinIdentity(t *testing.T) {
	ip := netip.MustParseAddr("203.0.113.7")
	b, err := EncodeFrameIdentity(FrameOpen, 9, ip, 4242, 0x1122334455667788, 0xaabbccddeeff0011, nil)
	if err != nil {
		t.Fatal(err)
	}
	f, n, err := Decode(b)
	if err != nil || n != len(b) {
		t.Fatalf("decode: %d %v", n, err)
	}
	if f.Identity != 0x1122334455667788 || f.Account != 0xaabbccddeeff0011 {
		t.Fatalf("identity: %x %x", f.Identity, f.Account)
	}
}

// A refused join is answered before the WebSocket upgrades and before the
// dedicated server sees a session or the join token is spent.
func TestAdmitJoinRefusesBeforeUpgrade(t *testing.T) {
	f := newFake(t, false)
	refused := false
	b, s := setup(t, Config{
		AllowedOrigins: []string{"play.example.com"},
		AdmitJoin: func(id string, r *http.Request, ip netip.Addr, sid, account string) error {
			if id != "d2-1" || sid != "" || account != "" {
				t.Errorf("unexpected admission identity: %q %q %q", id, sid, account)
			}
			refused = true
			return errors.New("match in progress")
		},
	}, f)
	_, resp, err := dial(s, "d2-1", "https://play.example.com", nil)
	if err == nil {
		t.Fatal("refused join upgraded")
	}
	if resp == nil || resp.StatusCode != http.StatusConflict {
		t.Fatalf("want 409, got %+v", resp)
	}
	if !refused {
		t.Fatal("AdmitJoin was not consulted")
	}
	if _, ok := f.first(FrameOpen); ok {
		t.Fatal("refused join reached the dedicated server")
	}
	if n := b.Connections(); n != 0 {
		t.Fatalf("refused join counted as a connection: %d", n)
	}
}

func TestAdmitJoinAdmitsMatch(t *testing.T) {
	f := newFake(t, true)
	_, s := setup(t, Config{AllowedOrigins: []string{"play.example.com"},
		AdmitJoin: func(string, *http.Request, netip.Addr, string, string) error { return nil }}, f)
	c, _, err := dial(s, "d2-1", "https://play.example.com", nil)
	if err != nil {
		t.Fatal(err)
	}
	c.Close(websocket.StatusNormalClosure, "")
}
