package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/dxx-rebirth/dxx-gateway/internal/registry"
	"github.com/dxx-rebirth/dxx-gateway/internal/rooms"
)

// A configured join password is reported as a flag on that server only, and
// the rooms block is advertised alongside it.
func TestBuildWiresJoinPasswordsAndRooms(t *testing.T) {
	t.Setenv("DXX_TEST_JOIN_PW", "lobby-secret")
	h, reg, err := build(fileConfig{
		Listen:      "127.0.0.1:0",
		MissionsDir: t.TempDir(),
		Servers: []registry.ServerConfig{
			{ID: "d2-1", Game: "d2x", RPC: "127.0.0.1:1", IPC: "127.0.0.1:2", JoinPasswordEnv: "DXX_TEST_JOIN_PW"},
			{ID: "d2-2", Game: "d2x", RPC: "127.0.0.1:3", IPC: "127.0.0.1:4"},
		},
		Web: &webConfig{Enabled: true},
		Rooms: &rooms.Config{
			Enabled: true, WorkDir: t.TempDir(), D2XBin: os.Args[0], D2DataDir: t.TempDir(),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	reg.PollOnce(t.Context()) // the listing shows polled servers, online or not
	var list struct {
		Servers []registry.Server `json:"servers"`
	}
	if err := json.Unmarshal(serve(t, h, "GET", "/api/servers", "").Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	flags := map[string]bool{}
	for _, s := range list.Servers {
		flags[s.ID] = s.PasswordRequired
	}
	if !flags["d2-1"] || flags["d2-2"] {
		t.Fatalf("password_required flags: %v", flags)
	}
	if rec := serve(t, h, "GET", "/api/web-config", ""); !strings.Contains(rec.Body.String(), `"rooms_enabled":true`) {
		t.Fatalf("rooms not advertised: %s", rec.Body)
	}
}

// serve fetches path from handler h without a network listener.
func serve(t *testing.T, h http.Handler, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(method, path, strings.NewReader(body)))
	return rec
}

func TestWebConfigAdvertisesRooms(t *testing.T) {
	h, _, err := build(fileConfig{
		Listen:      "127.0.0.1:0",
		MissionsDir: t.TempDir(),
		Web:         &webConfig{Enabled: true},
		Rooms:       &rooms.Config{Enabled: true, WorkDir: t.TempDir(), D2XBin: os.Args[0], D2DataDir: t.TempDir()},
	})
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		RoomsEnabled bool                         `json:"rooms_enabled"`
		Rooms        map[string]rooms.GameOptions `json:"rooms"`
	}
	rec := serve(t, h, "GET", "/api/web-config", "")
	if err := json.Unmarshal(rec.Body.Bytes(), &cfg); err != nil {
		t.Fatalf("web-config: %v: %s", err, rec.Body)
	}
	if !cfg.RoomsEnabled || len(cfg.Rooms["d2"].Modes) == 0 || cfg.Rooms["d1"].Modes != nil {
		t.Fatalf("web-config rooms: %s", rec.Body)
	}
}

func TestJoinPasswordNeverServed(t *testing.T) {
	t.Setenv("DXX_TEST_JOIN_PW", "lobby-secret")
	h, _, err := build(fileConfig{
		Listen:      "127.0.0.1:0",
		MissionsDir: t.TempDir(),
		Servers:     []registry.ServerConfig{{ID: "d2-1", Game: "d2x", RPC: "127.0.0.1:1", IPC: "127.0.0.1:2", JoinPasswordEnv: "DXX_TEST_JOIN_PW"}},
		Web:         &webConfig{Enabled: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	list := serve(t, h, "GET", "/api/servers", "")
	if strings.Contains(list.Body.String(), "lobby-secret") {
		t.Fatal("password leaked through /api/servers")
	}
	bad := serve(t, h, "POST", "/api/servers/d2-1/auth", `{"password":"wrong"}`)
	if bad.Code != http.StatusUnauthorized {
		t.Fatalf("wrong password through the built gateway: %d", bad.Code)
	}
	good := serve(t, h, "POST", "/api/servers/d2-1/auth", `{"password":"lobby-secret"}`)
	if good.Code != http.StatusOK || !strings.Contains(good.Body.String(), `"token"`) {
		t.Fatalf("right password through the built gateway: %d %s", good.Code, good.Body)
	}
}

func TestOversizedJoinPasswordRefused(t *testing.T) {
	t.Setenv("DXX_TEST_LONG_PW", strings.Repeat("p", 65))
	_, _, err := build(fileConfig{
		Listen:      "127.0.0.1:0",
		MissionsDir: t.TempDir(),
		Servers:     []registry.ServerConfig{{ID: "d2-1", Game: "d2x", RPC: "127.0.0.1:1", IPC: "127.0.0.1:2", JoinPasswordEnv: "DXX_TEST_LONG_PW"}},
	})
	if err == nil {
		t.Fatal("65 character join password accepted")
	}
}
