package webshell

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"testing/fstest"
)

func TestRegister(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "d1"), 0o755)
	body := []byte("hog data")
	os.WriteFile(filepath.Join(dir, "d1", "descent.hog"), body, 0o644)
	os.WriteFile(filepath.Join(dir, "d1", "descent.pig"), body, 0o644)
	os.MkdirAll(filepath.Join(dir, "d2"), 0o755)
	os.WriteFile(filepath.Join(dir, "d2", "d2demo.hog"), body, 0o644) // incomplete pack

	mux := http.NewServeMux()
	err := Register(mux, Config{
		Assets:       fstest.MapFS{"index.html": {Data: []byte("<html>")}, "shell.js": {Data: []byte("//")}, "settings.js": {Data: []byte("//")}},
		SharewareDir: dir,
	})
	if err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(mux)
	defer s.Close()

	resp, err := http.Get(s.URL + "/api/web-config")
	if err != nil {
		t.Fatal(err)
	}
	var cfg webConfig
	if err := json.NewDecoder(resp.Body).Decode(&cfg); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	sum := sha256.Sum256(body)
	if len(cfg.Shareware["d1"]) != 2 || cfg.Shareware["d1"][0].SHA256 != hex.EncodeToString(sum[:]) {
		t.Fatalf("bad d1 listing: %+v", cfg.Shareware)
	}
	if _, ok := cfg.Shareware["d2"]; ok {
		t.Fatal("incomplete d2 pack must be omitted")
	}
	for path, want := range map[string]int{
		"/": 200, "/shell.js": 200, "/settings.js": 200, "/shareware/d1/descent.hog": 200,
		"/shareware/d1/": 404, "/shareware/d1/missing.pig": 404, "/index.html/../x": 404,
	} {
		r, err := http.Get(s.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		r.Body.Close()
		if r.StatusCode != want && !(want == 404 && r.StatusCode == 301) {
			t.Errorf("%s: got %d want %d", path, r.StatusCode, want)
		}
	}
}

func TestRegisterRejectsBadURLs(t *testing.T) {
	err := Register(http.NewServeMux(), Config{SharewareURLs: map[string][]SharewareFile{"d1": {{Name: "descent.hog", URL: "https://cdn/x", SHA256: "abc"}}}})
	if err == nil {
		t.Fatal("expected error")
	}
}
