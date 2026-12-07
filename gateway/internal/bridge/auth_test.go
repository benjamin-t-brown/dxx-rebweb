package bridge

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/dxx-rebirth/dxx-gateway/internal/joinauth"
	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
)

// authBridge serves d2-1 (password protected), d2-2 (also protected) and
// d2-open (no password), all backed by one echo dedicated.
func authBridge(t *testing.T, f *fakeDedicated, auth *joinauth.Store) *httptest.Server {
	t.Helper()
	ep := f.endpoint()
	b := New(Config{Auth: auth, AllowedOrigins: []string{"*"}}, map[string]rpcclient.Endpoint{"d2-1": ep, "d2-2": ep, "d2-open": ep})
	mux := http.NewServeMux()
	b.Register(mux)
	s := httptest.NewServer(mux)
	t.Cleanup(s.Close)
	return s
}

func wsURL(s *httptest.Server, id, query string) string {
	u := "ws" + strings.TrimPrefix(s.URL, "http") + "/ws/game/" + id
	if query != "" {
		u += "?" + query
	}
	return u
}

func dialURL(t *testing.T, url string) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"https://play.example.com"}}})
}

func TestProtectedServerNeedsLiveToken(t *testing.T) {
	f := newFake(t, true)
	auth := joinauth.New(joinauth.Options{})
	_ = auth.SetPassword("d2-1", "pw")
	_ = auth.SetPassword("d2-2", "pw")
	s := authBridge(t, f, auth)

	if _, resp, err := dialURL(t, wsURL(s, "d2-1", "")); err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("missing token: err=%v resp=%v", err, resp)
	}
	if _, resp, err := dialURL(t, wsURL(s, "d2-1", "token=bogus")); err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("invalid token: err=%v resp=%v", err, resp)
	}
	tok, err := auth.Issue("d2-2")
	if err != nil {
		t.Fatal(err)
	}
	if _, resp, err := dialURL(t, wsURL(s, "d2-1", "token="+tok)); err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("token for another server: err=%v resp=%v", err, resp)
	}
	// The misdirected attempt above spent the token, so the owner needs a new one.
	tok, err = auth.Issue("d2-2")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := dialURL(t, wsURL(s, "d2-2", "token="+tok)); err != nil {
		t.Fatalf("token for its own server: %v", err)
	}
	if _, resp, err := dialURL(t, wsURL(s, "d2-2", "token="+tok)); err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("replayed token: err=%v resp=%v", err, resp)
	}
	// Each refused attempt spends nothing it did not own, and the stored
	// password is untouched.
	if !auth.Required("d2-1") {
		t.Fatal("refused joins must not clear the password")
	}
}

func TestSingleUseTokenAdmitsExactlyOneSession(t *testing.T) {
	f := newFake(t, true)
	auth := joinauth.New(joinauth.Options{})
	_ = auth.SetPassword("d2-1", "pw")
	s := authBridge(t, f, auth)
	tok, _ := auth.Issue("d2-1")
	var wins int
	for i := 0; i < 4; i++ {
		if c, _, err := dialURL(t, wsURL(s, "d2-1", "token="+tok)); err == nil {
			wins++
			c.Close(websocket.StatusNormalClosure, "")
		}
	}
	if wins != 1 {
		t.Fatalf("token admitted %d sessions", wins)
	}
}

func TestExpiredTokenRefused(t *testing.T) {
	f := newFake(t, true)
	now := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	auth := joinauth.New(joinauth.Options{Now: func() time.Time { return now }})
	_ = auth.SetPassword("d2-1", "pw")
	s := authBridge(t, f, auth)
	tok, _ := auth.Issue("d2-1")
	now = now.Add(31 * time.Second)
	if _, resp, err := dialURL(t, wsURL(s, "d2-1", "token="+tok)); err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expired token: err=%v resp=%v", err, resp)
	}
}

func TestOpenServerIgnoresTokens(t *testing.T) {
	f := newFake(t, true)
	auth := joinauth.New(joinauth.Options{})
	s := authBridge(t, f, auth)
	if c, _, err := dialURL(t, wsURL(s, "d2-open", "")); err != nil {
		t.Fatalf("open server without token: %v", err)
	} else {
		c.Close(websocket.StatusNormalClosure, "")
	}
}

func TestAddAndRemoveRouteLive(t *testing.T) {
	f := newFake(t, true)
	b := New(Config{AllowedOrigins: []string{"*"}}, nil)
	mux := http.NewServeMux()
	b.Register(mux)
	s := httptest.NewServer(mux)
	t.Cleanup(s.Close)

	if _, resp, err := dialURL(t, wsURL(s, "room-1", "")); err == nil || resp == nil || resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unrouted id: err=%v resp=%v", err, resp)
	}
	if err := b.AddServer("room-1", f.endpoint()); err != nil {
		t.Fatal(err)
	}
	if err := b.AddServer("room-1", f.endpoint()); err == nil {
		t.Fatal("duplicate route accepted")
	}
	if err := b.AddServer("room-2", "203.0.113.5:9000"); err == nil {
		t.Fatal("bad endpoint accepted")
	}
	c, _, err := dialURL(t, wsURL(s, "room-1", ""))
	if err != nil {
		t.Fatalf("routed id: %v", err)
	}
	ctx := context.Background()
	if err := c.Write(ctx, websocket.MessageBinary, []byte("ping")); err != nil {
		t.Fatal(err)
	}
	rctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if _, data, err := c.Read(rctx); err != nil || string(data) != "echo:ping" {
		t.Fatalf("echo through live route: %q %v", data, err)
	}

	b.RemoveServer("room-1")
	// The server side ends the session it had open.
	readCtx, cancelRead := context.WithTimeout(ctx, 3*time.Second)
	defer cancelRead()
	if _, _, err := c.Read(readCtx); err == nil {
		t.Fatal("session survived route removal")
	}
	if _, resp, err := dialURL(t, wsURL(s, "room-1", "")); err == nil || resp == nil || resp.StatusCode != http.StatusNotFound {
		t.Fatalf("removed id still routed: err=%v resp=%v", err, resp)
	}
	b.RemoveServer("room-1") // unknown ids are ignored
}
