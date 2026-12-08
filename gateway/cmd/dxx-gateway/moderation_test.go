package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/dxx-rebirth/dxx-gateway/internal/bans"
	"github.com/dxx-rebirth/dxx-gateway/internal/rooms"
)

// Without Discord configuration the account gate must be completely absent:
// no route, no cookie and no enforcement.
func TestDiscordGateOffByDefault(t *testing.T) {
	h, _, err := build(fileConfig{MissionsDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(h)
	defer s.Close()

	resp, err := http.Get(s.URL + "/auth/discord/login")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("login route while off: %d", resp.StatusCode)
	}

	// The first public request still gets a signed browser session cookie, so
	// a later session ban follows the browser.
	resp, err = http.Get(s.URL + "/api/servers")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	var session *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == bans.CookieName {
			session = c
		}
	}
	if session == nil || !session.HttpOnly || session.Value == "" {
		t.Fatalf("no signed session cookie: %+v", resp.Cookies())
	}
}

func TestDiscordGateConfigured(t *testing.T) {
	t.Setenv("TEST_DISCORD_ID", "client")
	t.Setenv("TEST_DISCORD_SECRET", "secret")
	h, _, err := build(fileConfig{
		MissionsDir: t.TempDir(),
		Web:         &webConfig{Enabled: true},
		Discord: &discordConfig{
			Enabled: true, ClientIDEnv: "TEST_DISCORD_ID", ClientSecretEnv: "TEST_DISCORD_SECRET",
			RedirectURL: "https://play.test/auth/discord/callback",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(h)
	defer s.Close()

	resp, err := http.Get(s.URL + "/auth/session")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var st struct {
		Enabled  bool `json:"enabled"`
		Verified bool `json:"verified"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
		t.Fatal(err)
	}
	if !st.Enabled || st.Verified {
		t.Fatalf("session: %+v", st)
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	if resp, err := client.Get(s.URL + "/auth/discord/login"); err != nil || resp.StatusCode != http.StatusTemporaryRedirect {
		t.Fatalf("login route: %v %v", resp, err)
	} else {
		resp.Body.Close()
	}

	// The shell advertises the gate so Create Game can offer require_login.
	resp, err = http.Get(s.URL + "/api/web-config")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(body), `"login_enabled":true`) {
		t.Fatalf("web config: %s", body)
	}
}

func TestBansFileIsLoaded(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "bans.json")
	if err := os.WriteFile(path, []byte(`{"version":1,"bans":[{"id":"ban-1","range":"127.0.0.1","reason":"test"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	data := filepath.Join(dir, "data")
	if err := os.Mkdir(data, 0o700); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "fake-dedicated")
	if err := os.WriteFile(bin, []byte("x"), 0o700); err != nil {
		t.Fatal(err)
	}
	h, _, err := build(fileConfig{
		MissionsDir: dir, BansFile: path,
		Rooms: &rooms.Config{Enabled: true, D2XBin: bin, D2DataDir: data, WorkDir: filepath.Join(dir, "work")},
	})
	if err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(h)
	defer s.Close()

	req, _ := http.NewRequest("POST", s.URL+"/api/rooms", strings.NewReader(`{"game":"d2","name":"x","mode":"anarchy","max_players":4,"kill_goal":0,"time_limit":0}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("banned create: %d %s", resp.StatusCode, body)
	}
}
