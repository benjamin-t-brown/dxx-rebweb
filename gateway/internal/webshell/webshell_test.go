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
	"net/url"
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

// /singleplayer (and /singleplayer/) serve the same shell page as /; shell.js picks the view.
func TestSingleplayerPageServesShell(t *testing.T) {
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
	for _, path := range []string{"/", "/singleplayer", "/singleplayer/"} {
		r, err := http.Get(s.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(r.Body)
		r.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if r.StatusCode != http.StatusOK {
			t.Fatalf("%s: got %d want 200", path, r.StatusCode)
		}
		if !strings.Contains(string(body), `id="singleplayer"`) || !strings.Contains(string(body), "Start Fullscreen") {
			t.Fatalf("%s does not serve the shell with the Singleplayer page", path)
		}
	}
	// The page's heading is the per-game splash PNG, followed by the launch GIF.
	for _, png := range []string{"/assets/d1-splash.png", "/assets/d2-splash.png"} {
		r, err := http.Get(s.URL + png)
		if err != nil {
			t.Fatal(err)
		}
		head := make([]byte, 4)
		_, err = io.ReadFull(r.Body, head)
		r.Body.Close()
		if err != nil || r.StatusCode != http.StatusOK || string(head[1:4]) != "PNG" {
			t.Fatalf("%s is not served as a PNG (status %d, head %q, err %v)", png, r.StatusCode, head, err)
		}
	}
	for _, gif := range []string{"/assets/d1-mega-missile.gif", "/assets/d2-earthshaker.gif"} {
		r, err := http.Get(s.URL + gif)
		if err != nil {
			t.Fatal(err)
		}
		head := make([]byte, 6)
		_, err = io.ReadFull(r.Body, head)
		r.Body.Close()
		if err != nil || r.StatusCode != http.StatusOK || string(head) != "GIF89a" {
			t.Fatalf("%s is not served as a GIF (status %d, head %q, err %v)", gif, r.StatusCode, head, err)
		}
	}
}

// The embedded shell serves the vendored Noto Sans UI face from /assets/ (no CDN,
// so it works offline and under a strict self-only policy).
func TestPlayServesFonts(t *testing.T) {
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
	font := get("/assets/NotoSans.ttf")
	if !bytes.HasPrefix(font, []byte{0x00, 0x01, 0x00, 0x00}) {
		t.Fatal("NotoSans.ttf is not a TrueType font")
	}
	if !strings.Contains(strings.ToUpper(string(get("/assets/NotoSans-OFL.txt"))), "SIL OPEN FONT LICENSE") {
		t.Fatal("Noto Sans license is not served alongside the font")
	}
	if !strings.Contains(string(get("/shell.css")), "url('/assets/NotoSans.ttf')") {
		t.Fatal("shell.css does not load the vendored Noto Sans face from /assets/")
	}
	// DescMenu, the fan-made Descent menu face used for the launch-screen labels.
	if !bytes.HasPrefix(get("/assets/DescMenu.ttf"), []byte{0x00, 0x01, 0x00, 0x00}) {
		t.Fatal("DescMenu.ttf is not a TrueType font")
	}
	if !strings.Contains(string(get("/assets/DescMenu-NOTICE.txt")), "freeware") {
		t.Fatal("DescMenu notice is not served alongside the font")
	}
	if !strings.Contains(string(get("/shell.css")), "url('/assets/DescMenu.ttf')") {
		t.Fatal("shell.css does not load the DescMenu face from /assets/")
	}
}

// /zip.js is the browser's ZIP reader; the Game Data modal loads it before shareware.js.
func TestZipJSServedBeforeShareware(t *testing.T) {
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
	r, err := http.Get(s.URL + "/zip.js")
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(r.Body)
	r.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if r.StatusCode != http.StatusOK || !strings.Contains(string(body), "DxxZip") {
		t.Fatalf("/zip.js: status %d, does not define DxxZip", r.StatusCode)
	}
	page, err := io.ReadAll(mustGet(t, s.URL+"/").Body)
	if err != nil {
		t.Fatal(err)
	}
	zi := strings.Index(string(page), `<script src="/zip.js`)
	si := strings.Index(string(page), `<script src="/shareware.js`)
	if zi < 0 || si < 0 || zi > si {
		t.Fatalf("index.html must load /zip.js before /shareware.js (zip at %d, shareware at %d)", zi, si)
	}
}

// The map preview is loaded by index.html from sibling scripts, so the gateway must serve both.  A missing
// route makes DxxMapParser/DxxMapPreview undefined in the browser, which used to break the whole shell.
func TestMapPreviewScriptsServed(t *testing.T) {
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
	for path, marker := range map[string]string{
		"/map_parser.js":  "DxxMapParser",
		"/map_preview.js": "DxxMapPreview",
	} {
		r, err := http.Get(s.URL + path)
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		body, err := io.ReadAll(r.Body)
		r.Body.Close()
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		if r.StatusCode != http.StatusOK || !strings.Contains(string(body), marker) {
			t.Fatalf("%s: status %d, does not define %s", path, r.StatusCode, marker)
		}
		if ct := r.Header.Get("Content-Type"); !strings.Contains(ct, "javascript") {
			t.Fatalf("%s: content type %q is not JavaScript", path, ct)
		}
	}
	page, err := io.ReadAll(mustGet(t, s.URL+"/").Body)
	if err != nil {
		t.Fatal(err)
	}
	pi := strings.Index(string(page), `<script src="/map_parser.js`)
	vi := strings.Index(string(page), `<script src="/map_preview.js`)
	si := strings.Index(string(page), `<script src="/shell.js`)
	if pi < 0 || vi < 0 || si < 0 {
		t.Fatalf("index.html must load /map_parser.js, /map_preview.js and /shell.js (parser %d, preview %d, shell %d)", pi, vi, si)
	}
	if pi > vi {
		t.Fatalf("index.html must load /map_parser.js before /map_preview.js (parser %d, preview %d)", pi, vi)
	}
	if vi > si {
		t.Fatalf("index.html must load /map_preview.js before /shell.js (preview %d, shell %d)", vi, si)
	}
}

func mustGet(t *testing.T, url string) *http.Response {
	t.Helper()
	r, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// Local retail zips are off by default: nothing is mounted and nothing is advertised.
func TestLocalRetailDisabledByDefault(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "d2-retail.zip"), []byte("PK"), 0o644); err != nil {
		t.Fatal(err)
	}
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
	r := mustGet(t, s.URL+"/local-retail/d2-retail.zip")
	r.Body.Close()
	if r.StatusCode != http.StatusNotFound {
		t.Fatalf("/local-retail/ without local_retail_dir: got %d want 404", r.StatusCode)
	}
	cfgResp := mustGet(t, s.URL+"/api/web-config")
	raw, err := io.ReadAll(cfgResp.Body)
	cfgResp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "local_retail") {
		t.Fatalf("web-config advertises local retail files while disabled: %s", raw)
	}
}

// With local_retail_dir set, only .zip files are served (read-only, never listed) and their URLs are advertised.
func TestLocalRetailServesZipsOnly(t *testing.T) {
	dir := t.TempDir()
	zipBody := []byte("PK pretend retail")
	for name, body := range map[string][]byte{"d2-retail.zip": zipBody, "d1-retail.zip": []byte("d1"), "notes.txt": []byte("secret")} {
		if err := os.WriteFile(filepath.Join(dir, name), body, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	assets, err := fs.Sub(web.Play, "play")
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	if err := Register(mux, Config{Assets: assets, LocalRetailDir: dir}); err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(mux)
	defer s.Close()

	r := mustGet(t, s.URL+"/local-retail/d2-retail.zip")
	body, err := io.ReadAll(r.Body)
	r.Body.Close()
	if err != nil || r.StatusCode != http.StatusOK || !bytes.Equal(body, zipBody) {
		t.Fatalf("zip: status %d, err %v, body %q", r.StatusCode, err, body)
	}
	for _, path := range []string{"/local-retail/notes.txt", "/local-retail/", "/local-retail/sub/", "/local-retail/missing.zip"} {
		r := mustGet(t, s.URL+path)
		r.Body.Close()
		if r.StatusCode != http.StatusNotFound {
			t.Errorf("%s: got %d want 404", path, r.StatusCode)
		}
	}

	cfgResp := mustGet(t, s.URL+"/api/web-config")
	var cfg webConfig
	if err := json.NewDecoder(cfgResp.Body).Decode(&cfg); err != nil {
		t.Fatal(err)
	}
	cfgResp.Body.Close()
	want := []LocalRetailFile{
		{Name: "d1-retail.zip", URL: "/local-retail/d1-retail.zip", Game: "d1"},
		{Name: "d2-retail.zip", URL: "/local-retail/d2-retail.zip", Game: "d2"},
	}
	if len(cfg.LocalRetail) != len(want) {
		t.Fatalf("local_retail: got %+v want %+v", cfg.LocalRetail, want)
	}
	for i := range want {
		if cfg.LocalRetail[i] != want[i] {
			t.Fatalf("local_retail[%d]: got %+v want %+v", i, cfg.LocalRetail[i], want[i])
		}
	}
}

// Symbolic links and directories named *.zip are neither advertised nor served: nothing outside the
// configured directory is reachable.
func TestLocalRetailRefusesLinksAndDirectories(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.zip"), []byte("PK secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "secret.zip"), filepath.Join(dir, "linked.zip")); err != nil {
		t.Skipf("symbolic links are unavailable here: %v", err)
	}
	if err := os.Mkdir(filepath.Join(dir, "folder.zip"), 0o755); err != nil {
		t.Fatal(err)
	}
	assets, err := fs.Sub(web.Play, "play")
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	if err := Register(mux, Config{Assets: assets, LocalRetailDir: dir}); err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(mux)
	defer s.Close()
	for _, path := range []string{"/local-retail/linked.zip", "/local-retail/folder.zip", "/local-retail/..%2Fsecret.zip"} {
		r := mustGet(t, s.URL+path)
		r.Body.Close()
		if r.StatusCode != http.StatusNotFound {
			t.Errorf("%s: got %d want 404", path, r.StatusCode)
		}
	}
	files, err := ScanLocalRetail(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 0 {
		t.Fatalf("advertised %+v; want no files", files)
	}
}

// Advertised URLs escape each file name, and the escaped URL serves that file.
func TestLocalRetailEscapesAdvertisedNames(t *testing.T) {
	dir := t.TempDir()
	name := "d2 retail #1 100%+&.zip"
	body := []byte("PK retail")
	if err := os.WriteFile(filepath.Join(dir, name), body, 0o644); err != nil {
		t.Fatal(err)
	}
	assets, err := fs.Sub(web.Play, "play")
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	if err := Register(mux, Config{Assets: assets, LocalRetailDir: dir}); err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(mux)
	defer s.Close()
	files, err := ScanLocalRetail(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 || files[0].Name != name {
		t.Fatalf("local retail files: %+v", files)
	}
	if strings.ContainsAny(files[0].URL, " #") {
		t.Fatalf("advertised URL is not escaped: %q", files[0].URL)
	}
	if got, err := url.PathUnescape(strings.TrimPrefix(files[0].URL, "/local-retail/")); err != nil || got != name {
		t.Fatalf("advertised URL %q does not decode to %q (%q, %v)", files[0].URL, name, got, err)
	}
	r := mustGet(t, s.URL+files[0].URL)
	got, err := io.ReadAll(r.Body)
	r.Body.Close()
	if err != nil || r.StatusCode != http.StatusOK || !bytes.Equal(got, body) {
		t.Fatalf("GET %s: status %d, err %v, body %q", files[0].URL, r.StatusCode, err, got)
	}
}

func TestLocalRetailMissingDirIsAnError(t *testing.T) {
	err := Register(http.NewServeMux(), Config{LocalRetailDir: filepath.Join(t.TempDir(), "absent")})
	if err == nil {
		t.Fatal("expected an error for a missing local_retail_dir")
	}
}

func cacheTestAssets(js string) fstest.MapFS {
	return fstest.MapFS{
		"index.html":   {Data: []byte(`<link rel="stylesheet" href="/shell.css"><img src="/assets/x.png"><script src="/shell.js"></script>`)},
		"shell.js":     {Data: []byte(js)},
		"shell.css":    {Data: []byte("body{}")},
		"assets/x.png": {Data: []byte("png")},
	}
}

func shortHash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])[:12]
}

func getBody(t *testing.T, url string) (*http.Response, string) {
	t.Helper()
	r, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(r.Body)
	return r, string(b)
}

func TestIndexReferencesVersionedShellFiles(t *testing.T) {
	var pages []string
	for _, js := range []string{"one", "two"} {
		mux := http.NewServeMux()
		if err := Register(mux, Config{Assets: cacheTestAssets(js)}); err != nil {
			t.Fatal(err)
		}
		s := httptest.NewServer(mux)
		for _, path := range []string{"/", "/singleplayer", "/singleplayer/"} {
			r, body := getBody(t, s.URL+path)
			if r.StatusCode != 200 || r.Header.Get("Cache-Control") != "no-cache" || r.Header.Get("ETag") == "" ||
				!strings.HasPrefix(r.Header.Get("Content-Type"), "text/html") {
				t.Fatalf("%s: bad response %d %v", path, r.StatusCode, r.Header)
			}
			for _, want := range []string{`href="/shell.css?v=` + shortHash("body{}") + `"`, `src="/shell.js?v=` + shortHash(js) + `"`, `src="/assets/x.png"`} {
				if !strings.Contains(body, want) {
					t.Fatalf("%s: missing %s in %s", path, want, body)
				}
			}
			if path == "/" {
				pages = append(pages, body)
				r2, _ := http.NewRequest("GET", s.URL+path, nil)
				r2.Header.Set("If-None-Match", r.Header.Get("ETag"))
				resp, err := http.DefaultClient.Do(r2)
				if err != nil {
					t.Fatal(err)
				}
				resp.Body.Close()
				if resp.StatusCode != http.StatusNotModified {
					t.Fatalf("index revalidation got %d", resp.StatusCode)
				}
			}
		}
		s.Close()
	}
	if pages[0] == pages[1] {
		t.Fatal("index did not change when shell.js changed")
	}
}

func TestRegisterFailsOnMissingReferencedShellFile(t *testing.T) {
	assets := fstest.MapFS{"index.html": {Data: []byte(`<script src="/vote.js"></script>`)}}
	if err := Register(http.NewServeMux(), Config{Assets: assets}); err == nil {
		t.Fatal("expected an error for a referenced but missing shell file")
	}
}

func TestShellFilesRevalidate(t *testing.T) {
	mux := http.NewServeMux()
	if err := Register(mux, Config{Assets: cacheTestAssets("one")}); err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(mux)
	defer s.Close()
	etag := `"` + shortHash("one") + `"`
	for _, path := range []string{"/shell.js", "/shell.js?v=anything"} {
		r, body := getBody(t, s.URL+path)
		if r.StatusCode != 200 || body != "one" || r.Header.Get("Cache-Control") != "no-cache" || r.Header.Get("ETag") != etag {
			t.Fatalf("%s: got %d %q %v", path, r.StatusCode, body, r.Header)
		}
		req, _ := http.NewRequest("GET", s.URL+path, nil)
		req.Header.Set("If-None-Match", etag)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusNotModified {
			t.Fatalf("%s: revalidation got %d", path, resp.StatusCode)
		}
	}
}

func TestGameFilesRevalidatableAndUnlisted(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "d1x-rebirth"), 0o755)
	os.WriteFile(filepath.Join(dir, "d1x-rebirth", "d1x-rebirth.js"), []byte("js"), 0o644)
	mux := http.NewServeMux()
	if err := Register(mux, Config{WasmDir: dir}); err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(mux)
	defer s.Close()
	r, body := getBody(t, s.URL+"/game/d1x-rebirth/d1x-rebirth.js")
	if r.StatusCode != 200 || body != "js" || r.Header.Get("Cache-Control") != "no-cache" || r.Header.Get("Last-Modified") == "" {
		t.Fatalf("got %d %v", r.StatusCode, r.Header)
	}
	for _, p := range []string{"/game/", "/game/d1x-rebirth/"} {
		if r, _ := getBody(t, s.URL+p); r.StatusCode != http.StatusNotFound {
			t.Fatalf("%s listing got %d", p, r.StatusCode)
		}
	}
}
