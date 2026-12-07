package admin

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/dxx-rebirth/dxx-gateway/internal/joinauth"
)

const secretJoin = "snow-day-lobby"

// passwordFixture adds a join password store and a runtime-added room.
func passwordFixture(t *testing.T) (*fixture, *joinauth.Store, *fakeCaller) {
	t.Helper()
	store := joinauth.New(joinauth.Options{})
	room := &fakeCaller{}
	f := newFixture(t, func(c *Config) {
		c.Passwords = store
		c.Source = func() []Server {
			return []Server{{ID: "room-7f", Name: "Room", Game: "d1x", Caller: room}}
		}
	})
	return f, store, room
}

func TestAdminSetsAndClearsJoinPasswordWithCSRFAndAudit(t *testing.T) {
	f, store, _ := passwordFixture(t)
	c, tok := f.login()
	path := "/admin/api/servers/d2-1/password"

	if w := f.do(req{method: "POST", path: path, body: `{"password":"` + secretJoin + `"}`, cookie: c}); w.Code != http.StatusForbidden {
		t.Fatalf("missing CSRF: %d", w.Code)
	}
	if store.Required("d2-1") {
		t.Fatal("rejected request changed the password")
	}

	w := f.do(req{method: "POST", path: path, body: `{"password":"` + secretJoin + `"}`, cookie: c, csrf: tok, origin: "http://gw.example"})
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"password_required":true`) {
		t.Fatalf("set: %d %s", w.Code, w.Body)
	}
	if strings.Contains(w.Body.String(), secretJoin) || !store.Required("d2-1") {
		t.Fatal("set reply leaks the password or did not apply it")
	}
	if _, err := store.Login("203.0.113.9", "d2-1", secretJoin); err != nil {
		t.Fatalf("admin-set password does not work for joins: %v", err)
	}

	w = f.do(req{method: "GET", path: "/admin/api/servers", cookie: c})
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"password_required":true`) || strings.Contains(w.Body.String(), secretJoin) {
		t.Fatalf("status listing: %d %s", w.Code, w.Body)
	}

	w = f.do(req{method: "POST", path: path, body: `{"password":""}`, cookie: c, csrf: tok, origin: "http://gw.example"})
	if w.Code != http.StatusOK || store.Required("d2-1") || !strings.Contains(w.Body.String(), `"password_required":false`) {
		t.Fatalf("clear: %d %s", w.Code, w.Body)
	}

	var sawSet, sawClear bool
	for _, e := range f.audit.entries(t) {
		if e.Action != "password" || e.Server != "d2-1" || e.Result != "ok" {
			continue
		}
		switch string(e.Params) {
		case `{"action":"set"}`:
			sawSet = true
		case `{"action":"clear"}`:
			sawClear = true
		}
	}
	if !sawSet || !sawClear {
		t.Fatalf("audit missing set/clear entries")
	}
	raw, _ := json.Marshal(f.audit.entries(t))
	if strings.Contains(string(raw), secretJoin) {
		t.Fatal("audit log contains the join password")
	}
}

func TestAdminPasswordValidationAndUnknownServer(t *testing.T) {
	f, store, _ := passwordFixture(t)
	c, tok := f.login()
	tooLong := strings.Repeat("p", joinauth.MaxPasswordLen+1)
	w := f.do(req{method: "POST", path: "/admin/api/servers/d2-1/password", body: `{"password":"` + tooLong + `"}`, cookie: c, csrf: tok, origin: "http://gw.example"})
	if w.Code != http.StatusBadRequest || store.Required("d2-1") {
		t.Fatalf("over-long password: %d", w.Code)
	}
	w = f.do(req{method: "POST", path: "/admin/api/servers/d2-1/password", body: `not json`, cookie: c, csrf: tok, origin: "http://gw.example"})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("bad body: %d", w.Code)
	}
	w = f.do(req{method: "POST", path: "/admin/api/servers/nope/password", body: `{"password":"x"}`, cookie: c, csrf: tok, origin: "http://gw.example"})
	if w.Code != http.StatusNotFound {
		t.Fatalf("unknown server: %d", w.Code)
	}
}

func TestAdminListsAndManagesRuntimeRooms(t *testing.T) {
	f, store, room := passwordFixture(t)
	c, tok := f.login()
	_ = store.SetPassword("room-7f", "room-pass")

	w := f.do(req{method: "GET", path: "/admin/api/servers", cookie: c})
	if !strings.Contains(w.Body.String(), `"id":"room-7f"`) || !strings.Contains(w.Body.String(), `"password_required":true`) {
		t.Fatalf("runtime room missing from list: %s", w.Body)
	}
	w = f.do(req{method: "POST", path: "/admin/api/servers/room-7f/kick", body: `{"slot_or_name":2}`, cookie: c, csrf: tok, origin: "http://gw.example"})
	if w.Code != http.StatusOK || len(room.mutations()) != 1 {
		t.Fatalf("runtime room action not proxied: %d", w.Code)
	}
	if _, err := store.Login("203.0.113.4", "room-7f", "room-pass"); err != nil {
		t.Fatal(err)
	}
}
