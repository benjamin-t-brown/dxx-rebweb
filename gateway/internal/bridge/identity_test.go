package bridge

import (
	"net/http"
	"testing"

	"github.com/dxx-rebirth/dxx-gateway/internal/bans"
)

func opens(f *fakeDedicated) []Frame {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]Frame, 0, len(f.frames))
	for _, fr := range f.frames {
		if fr.Type == FrameOpen {
			out = append(out, fr)
		}
	}
	return out
}

// A player who reloads the page or reconnects through a new WebSocket keeps
// the same signed browser session, so the dedicated server must receive the
// same identity token and can reclaim the retained slot.
func TestRejoinIdentitySurvivesAReconnect(t *testing.T) {
	f := newFake(t, false)
	codec := bans.NewSessionCodec("test")
	sid, err := codec.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	cookie := http.Header{}
	cookie.Set("Cookie", bans.CookieName+"="+codec.Sign(sid))
	_, s := setup(t, Config{AllowedOrigins: []string{"*"}, Sessions: codec}, f)

	c1, _, err := dial(s, "d2-1", "https://x.test", cookie.Clone())
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "first open", func() bool { return len(opens(f)) == 1 })
	c1.CloseNow()
	waitFor(t, "first close", func() bool { return f.count(FrameClose) == 1 })

	c2, _, err := dial(s, "d2-1", "https://x.test", cookie.Clone())
	if err != nil {
		t.Fatal(err)
	}
	defer c2.CloseNow()
	waitFor(t, "second open", func() bool { return len(opens(f)) == 2 })

	open := opens(f)
	if open[0].Identity == 0 || open[0].Identity != open[1].Identity {
		t.Fatalf("identity not stable: %x %x", open[0].Identity, open[1].Identity)
	}
	if open[0].Account != 0 || open[1].Account != 0 {
		t.Fatalf("anonymous session reported an account: %x %x", open[0].Account, open[1].Account)
	}
	// A different browser session must not inherit that identity.
	other, _ := codec.NewSession()
	otherCookie := http.Header{}
	otherCookie.Set("Cookie", bans.CookieName+"="+codec.Sign(other))
	c3, _, err := dial(s, "d2-1", "https://x.test", otherCookie)
	if err != nil {
		t.Fatal(err)
	}
	defer c3.CloseNow()
	waitFor(t, "third open", func() bool { return len(opens(f)) == 3 })
	all := opens(f)
	if all[2].Identity == 0 || all[2].Identity == all[0].Identity {
		t.Fatalf("distinct sessions share an identity: %x", all[2].Identity)
	}
}
