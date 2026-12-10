package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/dxx-rebirth/dxx-gateway/internal/registry"
)

// End to end over the real staged missions: catalog, manifest, download and
// the server browser's mission hash lookup.
func TestBuildWithStagedMissions(t *testing.T) {
	dir := filepath.Join("..", "..", "..", "shareware-data", "missions", "d2")
	if _, err := os.Stat(dir); err != nil {
		t.Skip("staged missions not present")
	}
	h, reg, err := build(fileConfig{
		MissionsDir: dir, PublicWSBase: "wss://x.test",
		Servers: []registry.ServerConfig{{ID: "d2-1", Game: "d2x", RPC: "127.0.0.1:1", IPC: "127.0.0.1:2"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	reg.PollOnce(context.Background())
	s := httptest.NewServer(h)
	defer s.Close()

	var list struct {
		Missions []struct {
			Slug, Sha256 string
			ManifestURL  string `json:"manifest_url"`
		}
	}
	getJSON(t, s.URL+"/api/missions", &list)
	if len(list.Missions) != 6 {
		t.Fatalf("want 6 d2 missions, got %d", len(list.Missions))
	}
	var man struct {
		Files []struct{ Name, Sha256, URL string }
	}
	getJSON(t, s.URL+list.Missions[0].ManifestURL, &man)
	resp, err := http.Get(s.URL + man.Files[1].URL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || !strings.HasPrefix(string(body), "DHF") {
		t.Fatalf("hog download: %d", resp.StatusCode)
	}
	var servers struct{ Servers []registry.Server }
	getJSON(t, s.URL+"/api/servers", &servers)
	if len(servers.Servers) != 1 || servers.Servers[0].Online || servers.Servers[0].WSURL != "wss://x.test/ws/game/d2-1" {
		t.Fatalf("servers: %+v", servers.Servers)
	}
}

func getJSON(t *testing.T, url string, v any) {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("%s: %d", url, resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(v); err != nil {
		t.Fatal(err)
	}
}

func TestBuildRejectsBadConfig(t *testing.T) {
	dir := t.TempDir()
	for _, cfg := range []fileConfig{
		{MissionsDir: dir, Servers: []registry.ServerConfig{{ID: "a"}, {ID: "a"}}},
		{MissionsDir: dir, Servers: []registry.ServerConfig{{ID: "a", RPC: "tcp:evil.example.com:80"}}},
		{MissionsDir: dir, Servers: []registry.ServerConfig{{ID: "a", RequireLogin: true}}},
		{MissionsDir: dir, TrustedProxies: []string{"nope"}},
		{MissionsDir: filepath.Join(dir, "missing")},
	} {
		if _, _, err := build(cfg); err == nil {
			t.Errorf("expected error for %+v", cfg)
		}
	}
}

func TestLoadConfigStrict(t *testing.T) {
	p := filepath.Join(t.TempDir(), "c.json")
	_ = os.WriteFile(p, []byte(`{"listen":":1","bogus":true}`), 0o600)
	if _, err := loadConfig(p); err == nil {
		t.Fatal("unknown field accepted")
	}
}

func TestWebRTCPublicIPEnv(t *testing.T) {
	const env = "DXX_TEST_WEBRTC_PUBLIC_IP"
	for _, tt := range []struct {
		name, literal, value string
		wantError            bool
	}{
		{name: "environment wins", literal: "invalid literal", value: "203.0.113.10"},
		{name: "empty environment uses literal", literal: "203.0.113.10"},
		{name: "empty environment validates literal", literal: "invalid literal", wantError: true},
		{name: "invalid environment fails startup", literal: "203.0.113.10", value: "invalid override", wantError: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv(env, tt.value)
			path := filepath.Join(t.TempDir(), "gateway.json")
			data := `{"webrtc_public_ip_env":"` + env + `","webrtc_public_ip":"` + tt.literal + `"}`
			if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
				t.Fatal(err)
			}
			cfg, err := loadConfig(path)
			if err != nil {
				t.Fatal(err)
			}
			cfg.MissionsDir = filepath.Dir(path)
			_, err = buildApp(cfg)
			if tt.wantError {
				if err == nil || !strings.Contains(err.Error(), "invalid webrtc_public_ip") {
					t.Fatalf("buildApp error = %v, want invalid webrtc_public_ip", err)
				}
			} else if err != nil {
				t.Fatal(err)
			}
		})
	}
}

// The browser shell is served at "/" next to the API, with the staged
// shareware packs listed (and hashed) in /api/web-config.
func TestBuildWithWebShell(t *testing.T) {
	h, _, err := build(fileConfig{
		MissionsDir: t.TempDir(),
		Web:         &webConfig{Enabled: true, SharewareDir: filepath.Join("..", "..", "..", "shareware-data")},
	})
	if err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(h)
	defer s.Close()
	for path, want := range map[string]string{"/": "data-mode=\"singleplayer\"", "/shell.js": "DxxShareware", "/api/web-config": "shareware"} {
		resp, err := http.Get(s.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != 200 || !strings.Contains(string(body), want) {
			t.Errorf("%s: status %d, missing %q", path, resp.StatusCode, want)
		}
	}
}
