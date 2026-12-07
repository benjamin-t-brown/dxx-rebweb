package webshell

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/dxx-rebirth/dxx-gateway/web"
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

// The embedded shell serves the vendored VT323 UI face from /assets/ (no CDN,
// so it works offline and under a strict self-only policy).
func TestPlayServesVT323(t *testing.T) {
	assets, err := fs.Sub(web.Play, "play")
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	if err := Register(mux, Config{Assets: assets}); err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(mux)
	defer s.Close()

	get := func(path string) []byte {
		t.Helper()
		r, err := http.Get(s.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Fatal(err)
		}
		if r.StatusCode != http.StatusOK {
			t.Fatalf("%s: got %d want 200", path, r.StatusCode)
		}
		return body
	}
	font := get("/assets/VT323-Regular.ttf")
	if !bytes.HasPrefix(font, []byte{0x00, 0x01, 0x00, 0x00}) {
		t.Fatal("VT323-Regular.ttf is not a TrueType font")
	}
	if !strings.Contains(strings.ToUpper(string(get("/assets/VT323-OFL.txt"))), "SIL OPEN FONT LICENSE") {
		t.Fatal("VT323 license is not served alongside the font")
	}
	if !strings.Contains(string(get("/shell.css")), "url('/assets/VT323-Regular.ttf')") {
		t.Fatal("shell.css does not load the vendored VT323 face from /assets/")
	}
}
