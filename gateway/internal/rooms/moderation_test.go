package rooms

import (
	"net/http"
	"testing"

	"github.com/dxx-rebirth/dxx-gateway/internal/auth"
	"github.com/dxx-rebirth/dxx-gateway/internal/bans"
	"github.com/dxx-rebirth/dxx-gateway/internal/registry"
)

func TestUnlistedRoomIsHiddenButResolvable(t *testing.T) {
	h := newHarness(t, Config{}, nil)
	req := sampleRequest()
	req.Unlisted = true
	resp, err := h.m.Create(t.Context(), "198.51.100.1", req)
	if err != nil {
		t.Fatal(err)
	}
	if !resp.Unlisted || resp.InviteURL != "https://play.example.test/?lobby="+resp.ID {
		t.Fatalf("response: %+v", resp)
	}
	for _, s := range h.reg.Servers() {
		if s.ID == resp.ID {
			t.Fatalf("unlisted room %s appeared in the browser", s.ID)
		}
	}
	s, ok := h.reg.Get(resp.ID)
	if !ok || !s.Unlisted || s.Name != "Lab Arena" {
		t.Fatalf("invite lookup: %+v %v", s, ok)
	}
}

func TestUnlistedLobbyIsHidden(t *testing.T) {
	h := newHarness(t, Config{}, nil)
	req := sampleRequest()
	req.WaitInLobby = true
	req.Unlisted = true
	resp, err := h.m.Create(t.Context(), "198.51.100.1", req)
	if err != nil {
		t.Fatal(err)
	}
	if !resp.Lobby || resp.InviteURL == "" {
		t.Fatalf("lobby response: %+v", resp)
	}
	for _, s := range h.reg.Servers() {
		if s.ID == resp.ID {
			t.Fatalf("unlisted lobby listed")
		}
	}
	if s, ok := h.reg.Get(resp.ID); !ok || !s.Unlisted {
		t.Fatalf("lobby invite lookup: %+v %v", s, ok)
	}
}

func TestBannedClientCannotCreateRoom(t *testing.T) {
	tbl, err := bans.New(bans.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tbl.Add(bans.Entry{Range: "198.51.100.0/24"}); err != nil {
		t.Fatal(err)
	}
	h := newHarness(t, Config{}, func(d *Deps) { d.Bans = tbl })
	_, err = h.m.Create(t.Context(), "198.51.100.7", sampleRequest())
	requireStatus(t, err, http.StatusForbidden)
	if len(h.reg.Servers()) != 0 {
		t.Fatal("banned client started a room")
	}
}

func TestPublicOnlyBanLeavesUnlistedRoomAlone(t *testing.T) {
	tbl, err := bans.New(bans.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tbl.Add(bans.Entry{Range: "198.51.100.7", PublicOnly: true}); err != nil {
		t.Fatal(err)
	}
	h := newHarness(t, Config{}, func(d *Deps) { d.Bans = tbl })
	req := sampleRequest()
	req.Unlisted = true
	if _, err := h.m.Create(t.Context(), "198.51.100.7", req); err != nil {
		t.Fatalf("private room blocked: %v", err)
	}
	req = sampleRequest()
	req.Name = "Public Arena"
	_, err = h.m.Create(t.Context(), "198.51.100.7", req)
	requireStatus(t, err, http.StatusForbidden)
}

func TestBanBySessionRefusesRoomCreation(t *testing.T) {
	tbl, err := bans.New(bans.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tbl.Add(bans.Entry{Session: "0123456789abcdef0123456789abcdef"}); err != nil {
		t.Fatal(err)
	}
	h := newHarness(t, Config{}, func(d *Deps) { d.Bans = tbl })
	_, err = h.m.CreateRequest(t.Context(), Requester{IP: "203.0.113.5", Session: "0123456789abcdef0123456789abcdef"}, sampleRequest())
	requireStatus(t, err, http.StatusForbidden)
}

func TestBanByVerifiedAccount(t *testing.T) {
	tbl, err := bans.New(bans.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tbl.Add(bans.Entry{Session: "123456789012345678"}); err != nil {
		t.Fatal(err)
	}
	h := newHarness(t, Config{}, func(d *Deps) { d.Bans = tbl })
	_, err = h.m.CreateRequest(t.Context(), Requester{
		IP: "203.0.113.5", Session: "ffffffffffffffffffffffffffffffff",
		Account: "123456789012345678", LoginVerified: true,
	}, sampleRequest())
	requireStatus(t, err, http.StatusForbidden)
}

func TestRequireLoginRoom(t *testing.T) {
	gate, err := auth.New(auth.Config{ClientID: "c", ClientSecret: "s", RedirectURL: "https://play.test/auth/discord/callback"})
	if err != nil {
		t.Fatal(err)
	}
	h := newHarness(t, Config{}, func(d *Deps) { d.Login = gate })

	req := sampleRequest()
	req.RequireLogin = true
	_, err = h.m.CreateRequest(t.Context(), Requester{IP: "198.51.100.9"}, req)
	requireStatus(t, err, http.StatusForbidden)
	if len(h.reg.Servers()) != 0 {
		t.Fatal("anonymous client started a login-gated room")
	}

	// Without a configured gate the flag is refused outright.
	h2 := newHarness(t, Config{}, nil)
	_, err = h2.m.CreateRequest(t.Context(), Requester{IP: "198.51.100.9", LoginVerified: true}, req)
	requireStatus(t, err, http.StatusBadRequest)

	// A verified requester with the gate configured succeeds and the server
	// is marked as requiring login.
	resp, err := h.m.CreateRequest(t.Context(), Requester{IP: "198.51.100.9", LoginVerified: true}, req)
	if err != nil {
		t.Fatal(err)
	}
	if !resp.RequireLogin {
		t.Fatalf("response: %+v", resp)
	}
	s, ok := h.reg.Get(resp.ID)
	if !ok || !s.RequireLogin {
		t.Fatalf("login flag not listed: %+v", s)
	}
	if !gate.Required(resp.ID) {
		t.Fatal("gate did not register the room")
	}
	// Removing the room clears the requirement.
	h.m.Close()
	if gate.Required(resp.ID) {
		t.Fatal("room teardown left the login requirement")
	}
}

func TestRequireLoginOffByDefault(t *testing.T) {
	gate, _ := auth.New(auth.Config{})
	h := newHarness(t, Config{}, func(d *Deps) { d.Login = gate })
	if _, err := h.m.CreateRequest(t.Context(), Requester{IP: "198.51.100.9"}, sampleRequest()); err != nil {
		t.Fatalf("zero-login room refused: %v", err)
	}
	var s registry.Server
	for _, v := range h.reg.Servers() {
		s = v
	}
	if s.RequireLogin {
		t.Fatal("unconfigured gate marked the room")
	}
}
