package registry

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"

	"github.com/dxx-rebirth/dxx-gateway/internal/auth"
	"github.com/dxx-rebirth/dxx-gateway/internal/bans"
)

func moderationRegistry(t *testing.T, banTable *bans.Table, login *auth.Gate, session string) (*Registry, http.Handler) {
	t.Helper()
	ep := fakeRPC(t, statusJSON, playersJSON)
	r := New(Options{
		Servers: []ServerConfig{
			{ID: "d2-public", Game: "d2x", RPC: ep},
			{ID: "d2-private", Game: "d2x", RPC: ep, Unlisted: true, JoinPassword: "secret"},
		},
		ClientIP: func(*http.Request) string { return "198.51.100.20" },
		Bans:     banTable,
		Login:    login,
		Session:  func(*http.Request) string { return session },
	})
	r.PollOnce(t.Context())
	mux := http.NewServeMux()
	r.Register(mux)
	return r, mux
}

func TestUnlistedServerIsHiddenButResolvable(t *testing.T) {
	_, mux := moderationRegistry(t, nil, nil, "")

	servers := getServers(t, mux)
	if len(servers) != 1 || servers[0].ID != "d2-public" {
		t.Fatalf("listing: %+v", servers)
	}

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/servers/d2-private", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("invite lookup: %d", rec.Code)
	}
	var s Server
	if err := json.Unmarshal(rec.Body.Bytes(), &s); err != nil {
		t.Fatal(err)
	}
	if s.ID != "d2-private" || !s.Unlisted || !s.PasswordRequired {
		t.Fatalf("lookup: %+v", s)
	}

	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/servers/nope", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown id: %d", rec.Code)
	}
}

func TestBannedClientCannotAuthenticate(t *testing.T) {
	tbl, err := bans.New(bans.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tbl.Add(bans.Entry{Range: "198.51.100.0/24"}); err != nil {
		t.Fatal(err)
	}
	_, mux := moderationRegistry(t, tbl, nil, "")
	rec := authPost(t, mux, "d2-private", `{"password":"secret"}`)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("banned auth: %d %s", rec.Code, rec.Body.String())
	}

	// A session ban blocks the same browser without a matching address.
	other, err := bans.New(bans.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := other.Add(bans.Entry{Session: "0123456789abcdef0123456789abcdef"}); err != nil {
		t.Fatal(err)
	}
	_, mux = moderationRegistry(t, other, nil, "0123456789abcdef0123456789abcdef")
	if rec := authPost(t, mux, "d2-private", `{"password":"secret"}`); rec.Code != http.StatusForbidden {
		t.Fatalf("banned session auth: %d", rec.Code)
	}
}

func TestRequireLoginBlocksAuth(t *testing.T) {
	gate, err := auth.New(auth.Config{ClientID: "c", ClientSecret: "s", RedirectURL: "https://x/auth/discord/callback"})
	if err != nil {
		t.Fatal(err)
	}
	gate.SetRequired("d2-private", true)
	_, mux := moderationRegistry(t, nil, gate, "")
	if rec := authPost(t, mux, "d2-private", `{"password":"secret"}`); rec.Code != http.StatusForbidden {
		t.Fatalf("login gate: %d %s", rec.Code, rec.Body.String())
	}
	// The unflagged public server is unaffected.
	if rec := authPost(t, mux, "d2-public", `{"password":"x"}`); rec.Code == http.StatusForbidden {
		t.Fatalf("wrong server gated: %d", rec.Code)
	}
	if !gate.Required("d2-private") {
		t.Fatal("required flag not registered")
	}
}

func TestStaticRequireLoginIsRegistered(t *testing.T) {
	gate, err := auth.New(auth.Config{ClientID: "c", ClientSecret: "s", RedirectURL: "https://x/auth/discord/callback"})
	if err != nil {
		t.Fatal(err)
	}
	ep := fakeRPC(t, statusJSON, playersJSON)
	New(Options{
		Servers: []ServerConfig{{ID: "d2-hard", Game: "d2x", RPC: ep, RequireLogin: true}},
		Login:   gate,
	})
	if !gate.Required("d2-hard") {
		t.Fatal("static require_login not registered")
	}
}

func TestBlocklistAppliesOnlyToPublicServers(t *testing.T) {
	tbl, err := bans.New(bans.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tbl.Add(bans.Entry{Range: netip.MustParseAddr("198.51.100.20").String(), PublicOnly: true}); err != nil {
		t.Fatal(err)
	}
	_, mux := moderationRegistry(t, tbl, nil, "")
	if rec := authPost(t, mux, "d2-private", `{"password":"secret"}`); rec.Code != http.StatusOK {
		t.Fatalf("private server blocked by public-only entry: %d %s", rec.Code, rec.Body.String())
	}
}
