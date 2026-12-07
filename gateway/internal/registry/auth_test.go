package registry

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/dxx-rebirth/dxx-gateway/internal/joinauth"
)

const testPassword = "lan-party-2026"

func authPost(t *testing.T, h http.Handler, id, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest("POST", "/api/servers/"+id+"/auth", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func passwordRegistry(t *testing.T) (*Registry, http.Handler) {
	t.Helper()
	ep := fakeRPC(t, statusJSON, playersJSON)
	r := New(Options{
		Servers: []ServerConfig{
			{ID: "d2-1", Game: "d2x", RPC: ep, JoinPassword: testPassword},
			{ID: "d2-open", Game: "d2x", RPC: ep},
		},
		ClientIP: func(*http.Request) string { return "198.51.100.20" },
	})
	r.PollOnce(t.Context())
	mux := http.NewServeMux()
	r.Register(mux)
	return r, mux
}

func TestPasswordRequiredIsAdvertisedButNeverLeaks(t *testing.T) {
	_, mux := passwordRegistry(t)
	list := getServers(t, mux)
	byID := map[string]Server{}
	for _, s := range list {
		byID[s.ID] = s
	}
	if !byID["d2-1"].PasswordRequired || byID["d2-open"].PasswordRequired {
		t.Fatalf("password_required wrong: %+v", list)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/servers", nil))
	if strings.Contains(rec.Body.String(), testPassword) || !strings.Contains(rec.Body.String(), `"password_required":true`) {
		t.Fatalf("listing leaks or omits the flag: %s", rec.Body.String())
	}
}

func TestAuthIssuesSingleUseToken(t *testing.T) {
	r, mux := passwordRegistry(t)
	if rec := authPost(t, mux, "d2-1", `{"password":"nope"}`); rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong password: %d", rec.Code)
	}
	rec := authPost(t, mux, "d2-1", `{"password":"`+testPassword+`"}`)
	if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("correct password: %d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || out.Token == "" {
		t.Fatalf("no token: %s", rec.Body.String())
	}
	if !r.Auth().Consume("d2-1", out.Token) {
		t.Fatal("token from /auth must be accepted once by the bridge")
	}
	if r.Auth().Consume("d2-1", out.Token) {
		t.Fatal("token replay accepted")
	}
}

func TestAuthErrors(t *testing.T) {
	_, mux := passwordRegistry(t)
	cases := []struct {
		name, id, body string
		want           int
	}{
		{"unknown server", "nope", `{"password":"x"}`, http.StatusNotFound},
		{"open server", "d2-open", `{"password":"x"}`, http.StatusBadRequest},
		{"unknown field", "d2-1", `{"password":"x","extra":1}`, http.StatusBadRequest},
		{"not json", "d2-1", `password=x`, http.StatusBadRequest},
	}
	for _, c := range cases {
		if rec := authPost(t, mux, c.id, c.body); rec.Code != c.want {
			t.Errorf("%s: got %d want %d (%s)", c.name, rec.Code, c.want, rec.Body.String())
		}
	}
}

func TestAuthRateLimitedPerIP(t *testing.T) {
	_, mux := passwordRegistry(t)
	for i := 0; i < 10; i++ {
		authPost(t, mux, "d2-1", `{"password":"guess"}`)
	}
	rec := authPost(t, mux, "d2-1", `{"password":"`+testPassword+`"}`)
	if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") == "" {
		t.Fatalf("eleventh attempt: %d", rec.Code)
	}
	if strings.Contains(rec.Body.String(), testPassword) {
		t.Fatal("rate-limit reply leaks the password")
	}
}

func TestAddServerIsListedImmediately(t *testing.T) {
	ep := fakeRPC(t, statusJSON, playersJSON)
	r := New(Options{PollInterval: 1 << 40})
	mux := http.NewServeMux()
	r.Register(mux)
	if len(getServers(t, mux)) != 0 {
		t.Fatal("empty registry must list nothing")
	}
	if err := r.AddServer(ServerConfig{ID: "room-a1", Game: "d1x", Name: "Room A", RPC: ep, JoinPassword: "pw"}); err != nil {
		t.Fatal(err)
	}
	list := getServers(t, mux)
	if len(list) != 1 || !list[0].Online || list[0].ID != "room-a1" || list[0].Name != "Room A" || !list[0].PasswordRequired {
		t.Fatalf("added server not listed live: %+v", list)
	}
	if err := r.AddServer(ServerConfig{ID: "room-a1", RPC: ep}); err == nil {
		t.Fatal("duplicate id accepted")
	}
	if err := r.AddServer(ServerConfig{ID: "Bad Id", RPC: ep}); err == nil {
		t.Fatal("malformed id accepted")
	}
	if err := r.AddServer(ServerConfig{ID: "room-a2", RPC: ep, JoinPassword: strings.Repeat("p", joinauth.MaxPasswordLen+1)}); err == nil {
		t.Fatal("over-long password accepted")
	}
	if len(getServers(t, mux)) != 1 {
		t.Fatal("failed adds must not leave listings behind")
	}
	r.RemoveServer("room-a1")
	if len(getServers(t, mux)) != 0 {
		t.Fatal("removed server still listed")
	}
	if r.Auth().Required("room-a1") {
		t.Fatal("removed server kept its password")
	}
	if rec := authPost(t, mux, "room-a1", `{"password":"pw"}`); rec.Code != http.StatusNotFound {
		t.Fatalf("auth on removed server: %d", rec.Code)
	}
	r.RemoveServer("room-a1") // unknown ids are ignored
}

// Adds, removals, listings and polls overlap; run under -race.
func TestConcurrentAddRemoveListing(t *testing.T) {
	ep := fakeRPC(t, statusJSON, playersJSON)
	r := New(Options{PollInterval: 1 << 40})
	mux := http.NewServeMux()
	r.Register(mux)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			id := fmt.Sprintf("room-%02x", i)
			for j := 0; j < 5; j++ {
				_ = r.AddServer(ServerConfig{ID: id, Game: "d2x", RPC: ep, JoinPassword: "pw"})
				_ = r.Servers()
				r.PollOnce(t.Context())
				r.RemoveServer(id)
			}
		}(i)
	}
	wg.Wait()
	if n := len(r.Servers()); n != 0 {
		t.Fatalf("%d servers left after churn", n)
	}
}
