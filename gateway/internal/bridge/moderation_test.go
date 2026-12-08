package bridge

import (
	"net/http"
	"net/netip"
	"testing"

	"github.com/coder/websocket"

	"github.com/dxx-rebirth/dxx-gateway/internal/auth"
	"github.com/dxx-rebirth/dxx-gateway/internal/bans"
)

func TestBannedAddressAndSessionRejected(t *testing.T) {
	f := newFake(t, false)
	tbl, err := bans.New(bans.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tbl.Add(bans.Entry{Range: "127.0.0.1"}); err != nil {
		t.Fatal(err)
	}
	_, s := setup(t, Config{AllowedOrigins: []string{"*"}, Bans: tbl}, f)
	if c, resp, err := dial(s, "d2-1", "https://x.test", nil); err == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("banned address: %v %v", resp, err)
	} else if c != nil {
		c.CloseNow()
	}
	if f.count(FrameOpen) != 0 {
		t.Fatal("banned client reached the dedicated server")
	}

	// A session ban blocks a browser on a clean address.
	tbl2, _ := bans.New(bans.Options{})
	codec := bans.NewSessionCodec("test")
	sid, _ := codec.NewSession()
	if _, err := tbl2.Add(bans.Entry{Session: sid}); err != nil {
		t.Fatal(err)
	}
	_, s2 := setup(t, Config{AllowedOrigins: []string{"*"}, Bans: tbl2, Sessions: codec}, f)
	hdr := http.Header{}
	hdr.Set("Cookie", bans.CookieName+"="+codec.Sign(sid))
	if c, resp, err := dial(s2, "d2-1", "https://x.test", hdr); err == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("banned session: %v %v", resp, err)
	} else if c != nil {
		c.CloseNow()
	}
}

func TestDisconnectMatchingEndsLiveSession(t *testing.T) {
	f := newFake(t, false)
	b, s := setup(t, Config{AllowedOrigins: []string{"*"}}, f)
	c, _, err := dial(s, "d2-1", "https://x.test", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	waitFor(t, "open", func() bool { return f.count(FrameOpen) == 1 })
	open, _ := f.first(FrameOpen)
	b.DisconnectMatching(func(ip netip.Addr, sid, account string, public bool) bool {
		return netip.AddrFrom4([4]byte{open.IP[0], open.IP[1], open.IP[2], open.IP[3]}) == ip
	})
	waitFor(t, "close frame", func() bool { return f.count(FrameClose) == 1 })
	if _, _, err := c.Read(t.Context()); err == nil {
		t.Fatal("banned websocket stayed open")
	}
	waitFor(t, "session to drain", func() bool { return b.Connections() == 0 })
}

func TestPublicOnlyBanRespectsVisibility(t *testing.T) {
	f := newFake(t, false)
	tbl, _ := bans.New(bans.Options{})
	if _, err := tbl.Add(bans.Entry{Range: "127.0.0.1", PublicOnly: true}); err != nil {
		t.Fatal(err)
	}
	// A private room is exempt from the datacenter blocklist.
	_, s := setup(t, Config{AllowedOrigins: []string{"*"}, Bans: tbl, Public: func(string) bool { return false }}, f)
	c, _, err := dial(s, "d2-1", "https://x.test", nil)
	if err != nil {
		t.Fatalf("private room blocked: %v", err)
	}
	c.CloseNow()
	// A public server is not.
	_, s2 := setup(t, Config{AllowedOrigins: []string{"*"}, Bans: tbl, Public: func(string) bool { return true }}, f)
	if _, resp, err := dial(s2, "d2-1", "https://x.test", nil); err == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("public server not blocked: %v %v", resp, err)
	}
}

func TestRequireLoginRejectsAnonymous(t *testing.T) {
	f := newFake(t, false)
	gate, err := auth.New(auth.Config{ClientID: "c", ClientSecret: "s", RedirectURL: "https://x/auth/discord/callback"})
	if err != nil {
		t.Fatal(err)
	}
	gate.SetRequired("d2-1", true)
	_, s := setup(t, Config{AllowedOrigins: []string{"*"}, Login: gate}, f)
	if _, resp, err := dial(s, "d2-1", "https://x.test", nil); err == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("anonymous login-gated join: %v %v", resp, err)
	}
}

var _ = websocket.StatusNormalClosure
