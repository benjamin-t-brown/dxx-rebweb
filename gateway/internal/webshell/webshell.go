// Package webshell serves the player-facing browser shell: the embedded web
// app, the Emscripten game builds, and the shareware data files together with
// the SHA-256 digests the shell verifies after downloading them.
package webshell

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/dxx-rebirth/dxx-gateway/internal/rooms"
)

// SharewareFile is one file of a shareware pack as the shell sees it.
type SharewareFile struct {
	Name   string `json:"name"`
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size,omitempty"`
}

// LocalRetailFile is a retail .zip offered for pasting into the Game Data modal
// on a local test gateway.  Game is "d1" or "d2" when the file name starts with it.
type LocalRetailFile struct {
	Name string `json:"name"`
	URL  string `json:"url"`
	Game string `json:"game,omitempty"`
}

// Config configures Register.
type Config struct {
	// Assets is the embedded shell (rooted at the directory holding index.html).
	Assets fs.FS
	// WasmDir holds the Emscripten builds as <WasmDir>/d1x-rebirth/d1x-rebirth.js
	// (the scons builddir layout).  Served under /game/.  Empty disables.
	WasmDir string
	// SharewareDir holds d1/ and d2/ subdirectories with the shareware packs.
	// Served under /shareware/ with digests computed at startup.  Empty disables.
	SharewareDir string
	// SharewareURLs overrides SharewareDir with explicit (CDN) files per game.
	SharewareURLs map[string][]SharewareFile
	// LocalRetailDir holds retail .zip files for local testing.  Served read-only
	// under /local-retail/ (never listed) and advertised in /api/web-config.
	// Empty (the default, and always in production) disables.
	LocalRetailDir string
	// Rooms lists the games, modes and missions players can pick when they
	// create a room.  Empty disables the Create Game button.
	Rooms map[string]rooms.GameOptions
	// LoginEnabled advertises the optional account gate, so Create Game can
	// offer a require_login choice and the shell can show the sign-in link.
	LoginEnabled bool
}

// SharewareNames lists the files each game needs in /data.
var SharewareNames = map[string][]string{
	"d1": {"descent.hog", "descent.pig"},
	"d2": {"d2demo.hog", "d2demo.ham", "d2demo.pig"},
}

type webConfig struct {
	Shareware    map[string][]SharewareFile   `json:"shareware"`
	GameBase     string                       `json:"game_base,omitempty"`
	RoomsEnabled bool                         `json:"rooms_enabled"`
	Rooms        map[string]rooms.GameOptions `json:"rooms,omitempty"`
	LocalRetail  []LocalRetailFile            `json:"local_retail,omitempty"`
	LoginEnabled bool                         `json:"login_enabled"`
	// GameAssets maps d1/d2 to the content-hashed engine URLs ("js", "wasm").
	GameAssets map[string]map[string]string `json:"game_assets,omitempty"`
}

// gameFileHashes returns a short content hash for each engine .js/.wasm under dir, keyed by the path
// below /game/ (e.g. "d1x-rebirth/d1x-rebirth.js"), and the versioned URLs per game.
func gameFileHashes(dir string) (map[string]string, map[string]map[string]string) {
	hashes := map[string]string{}
	assets := map[string]map[string]string{}
	for _, game := range []string{"d1", "d2"} {
		name := game + "x-rebirth"
		for _, kind := range []string{"js", "wasm"} {
			rel := name + "/" + name + "." + kind
			sum, _, err := hashFile(filepath.Join(dir, name, name+"."+kind))
			if err != nil {
				continue
			}
			hashes[rel] = sum[:12]
			if assets[game] == nil {
				assets[game] = map[string]string{}
			}
			assets[game][kind] = "/game/" + rel + "?v=" + sum[:12]
		}
	}
	return hashes, assets
}

func hashFile(path string) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

// Scan builds the shareware listing for a directory laid out as d1/ and d2/.
// Games whose files are not all present are omitted.
func Scan(dir string) (map[string][]SharewareFile, error) {
	out := map[string][]SharewareFile{}
	for game, names := range SharewareNames {
		var files []SharewareFile
		for _, name := range names {
			sum, size, err := hashFile(filepath.Join(dir, game, name))
			if err != nil {
				files = nil
				break
			}
			files = append(files, SharewareFile{Name: name, URL: "/shareware/" + game + "/" + name, SHA256: sum, Size: size})
		}
		if files != nil {
			out[game] = files
		}
	}
	return out, nil
}

// ScanLocalRetail lists the .zip files directly inside dir, sorted by name.  Only regular files are
// listed: directories and symbolic links are skipped, so nothing outside dir is advertised.
func ScanLocalRetail(dir string) ([]LocalRetailFile, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var out []LocalRetailFile
	for _, e := range entries {
		if !e.Type().IsRegular() || !strings.EqualFold(filepath.Ext(e.Name()), ".zip") {
			continue
		}
		f := LocalRetailFile{Name: e.Name(), URL: "/local-retail/" + url.PathEscape(e.Name())}
		if prefix, _, ok := strings.Cut(strings.ToLower(e.Name()), "-"); ok && (prefix == "d1" || prefix == "d2") {
			f.Game = prefix
		}
		out = append(out, f)
	}
	return out, nil
}

// Register adds the shell routes to mux.
func Register(mux *http.ServeMux, cfg Config) error {
	cfg_ := webConfig{Shareware: map[string][]SharewareFile{}, RoomsEnabled: len(cfg.Rooms) > 0, Rooms: cfg.Rooms, LoginEnabled: cfg.LoginEnabled}
	if cfg.LocalRetailDir != "" {
		files, err := ScanLocalRetail(cfg.LocalRetailDir)
		if err != nil {
			return fmt.Errorf("local_retail_dir: %w", err)
		}
		cfg_.LocalRetail = files
		mux.Handle("GET /local-retail/{name}", localRetailHandler(cfg.LocalRetailDir))
	}
	if cfg.SharewareDir != "" {
		scanned, err := Scan(cfg.SharewareDir)
		if err != nil {
			return fmt.Errorf("shareware_dir: %w", err)
		}
		cfg_.Shareware = scanned
		for _, game := range []string{"d1", "d2"} {
			if _, ok := scanned[game]; !ok {
				continue
			}
			dir := http.Dir(filepath.Join(cfg.SharewareDir, game))
			prefix := "/shareware/" + game + "/"
			mux.Handle("GET "+prefix, http.StripPrefix(prefix, noIndex(dir)))
		}
	}
	for game, files := range cfg.SharewareURLs {
		if _, ok := SharewareNames[game]; !ok {
			return fmt.Errorf("shareware_urls: unknown game %q", game)
		}
		for _, f := range files {
			if len(f.SHA256) != 64 || f.URL == "" || f.Name == "" {
				return fmt.Errorf("shareware_urls: %s/%s needs name, url and a 64 hex digit sha256", game, f.Name)
			}
		}
		cfg_.Shareware[game] = files
	}
	if cfg.WasmDir != "" {
		cfg_.GameBase = "/game"
		game := http.StripPrefix("/game/", precompressed(http.Dir(cfg.WasmDir), noIndex(http.Dir(cfg.WasmDir))))
		gameHashes, gameAssets := gameFileHashes(cfg.WasmDir)
		cfg_.GameAssets = gameAssets
		mux.HandleFunc("GET /game/", func(w http.ResponseWriter, r *http.Request) {
			// Only a request carrying the file's current hash is immutable; a stale or missing ?v= must revalidate.
			cc := "no-cache"
			if h, ok := gameHashes[strings.TrimPrefix(r.URL.Path, "/game/")]; ok && r.URL.Query().Get("v") == h {
				cc = "public, max-age=31536000, immutable"
			}
			w.Header().Set("Cache-Control", cc)
			game.ServeHTTP(w, r)
		})
	}
	mux.HandleFunc("GET /api/web-config", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-cache")
		_ = json.NewEncoder(w).Encode(cfg_)
	})
	if cfg.Assets != nil {
		files := http.FileServerFS(cfg.Assets)
		hashes := map[string]string{}
		for _, name := range shellFiles {
			data, err := fs.ReadFile(cfg.Assets, name)
			if err != nil {
				continue
			}
			sum := sha256.Sum256(data)
			hashes[name] = hex.EncodeToString(sum[:])[:12]
		}
		page, err := versionedIndex(cfg.Assets, hashes)
		if err != nil {
			return err
		}
		pages := map[string]*indexPage{
			"":   withSocialPreview(page, "DXX-Rebweb", "Play Descent and Descent II in your browser.", "d1", "Descent banner"),
			"d1": withSocialPreview(page, "Play Descent in your browser", "Fly through the mines in Descent on DXX-Rebweb.", "d1", "Descent banner"),
			"d2": withSocialPreview(page, "Play Descent II in your browser", "Fly through the mines in Descent II on DXX-Rebweb.", "d2", "Descent II banner"),
		}
		servePage := func(w http.ResponseWriter, r *http.Request) {
			selected := pages[r.URL.Query().Get("game")]
			if selected == nil {
				selected = pages[""]
			}
			if selected == nil {
				files.ServeHTTP(w, r)
				return
			}
			w.Header().Set("Cache-Control", "no-cache")
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("ETag", `"`+selected.etag+`"`)
			http.ServeContent(w, r, "index.html", time.Time{}, bytes.NewReader(selected.body))
		}
		mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-cache")
			servePage(w, r)
		})
		// The Singleplayer page is the same shell; shell.js picks the view from the path.
		for _, p := range []string{"GET /singleplayer", "GET /singleplayer/"} {
			mux.HandleFunc(p, func(w http.ResponseWriter, r *http.Request) {
				if page == nil {
					w.Header().Set("Cache-Control", "no-cache")
					http.ServeFileFS(w, r, cfg.Assets, "index.html")
					return
				}
				servePage(w, r)
			})
		}
		// The embedded files have no modtime, so revalidation relies on a content-hash ETag.
		for _, name := range shellFiles {
			etag := hashes[name]
			mux.HandleFunc("GET /"+name, func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cache-Control", "no-cache")
				if etag != "" {
					w.Header().Set("ETag", `"`+etag+`"`)
				}
				files.ServeHTTP(w, r)
			})
		}
		mux.Handle("GET /assets/", files)
	}
	return nil
}

// shellFiles are the embedded shell scripts and stylesheets index.html references.
var shellFiles = []string{"shell.js", "shell.css", "missions.js", "zip.js", "shareware.js", "vote.js", "browser.js", "replay.js", "settings.js", "touch_controls.js", "map_parser.js", "map_preview.js"}

type indexPage struct {
	body []byte
	etag string
}

// versionedIndex returns index.html with ?v=<content hash> appended to every reference to a shell file, so
// a changed file gets a new URL.  It returns nil when the assets have no index.html.
func versionedIndex(assets fs.FS, hashes map[string]string) (*indexPage, error) {
	raw, err := fs.ReadFile(assets, "index.html")
	if err != nil {
		return nil, nil
	}
	body := string(raw)
	for _, name := range shellFiles {
		for _, attr := range []string{"src", "href"} {
			old := attr + `="/` + name + `"`
			if !strings.Contains(body, old) {
				continue
			}
			h, ok := hashes[name]
			if !ok {
				return nil, fmt.Errorf("index.html references /%s but it is missing from the assets", name)
			}
			body = strings.ReplaceAll(body, old, attr+`="/`+name+`?v=`+h+`"`)
		}
	}
	return newIndexPage([]byte(body)), nil
}

func newIndexPage(body []byte) *indexPage {
	sum := sha256.Sum256(body)
	return &indexPage{body: body, etag: hex.EncodeToString(sum[:])[:16]}
}

func withSocialPreview(page *indexPage, title, description, game, imageAlt string) *indexPage {
	const marker = "<!-- social preview -->"
	if page == nil || !bytes.Contains(page.body, []byte(marker)) {
		return page
	}
	// Keep the shared URL as the link target, including its game and data parameters.
	tags := fmt.Sprintf(`<meta property="og:type" content="website">
<meta property="og:site_name" content="DXX-Rebweb">
<meta property="og:title" content="%s">
<meta property="og:description" content="%s">
<meta property="og:image" content="https://dxx.revirtualis.com/assets/%s-splash.png">
<meta property="og:image:alt" content="%s">`,
		html.EscapeString(title), html.EscapeString(description), game, html.EscapeString(imageAlt))
	return newIndexPage(bytes.Replace(page.body, []byte(marker), []byte(tags), 1))
}

// localRetailHandler serves the retail .zip files that ScanLocalRetail lists, and nothing else.  The file is
// opened through os.OpenRoot, so no path, symbolic link or race can reach outside dir, and the opened file
// must be a regular file before it is served.  The root is opened per request so no directory handle outlives it.
func localRetailHandler(dir string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := r.PathValue("name")
		if name != filepath.Base(name) || name == "." || name == ".." || !strings.EqualFold(filepath.Ext(name), ".zip") {
			http.NotFound(w, r)
			return
		}
		root, err := os.OpenRoot(dir)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer root.Close()
		f, err := root.Open(name)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		http.ServeContent(w, r, name, info.ModTime(), f)
	})
}

// acceptsEncoding reports whether an Accept-Encoding header allows the coding
// (q=0 refuses it; a "*" entry applies when the coding is not named).
func acceptsEncoding(header, coding string) bool {
	star := false
	for _, part := range strings.Split(header, ",") {
		name, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		name = strings.ToLower(strings.TrimSpace(name))
		ok := true
		for _, p := range strings.Split(params, ";") {
			k, v, found := strings.Cut(strings.TrimSpace(p), "=")
			if found && strings.EqualFold(strings.TrimSpace(k), "q") {
				if q, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && q <= 0 {
					ok = false
				}
			}
		}
		if name == coding {
			return ok
		}
		if name == "*" {
			star = ok
		}
	}
	return star
}

// precompressed serves <file>.br / <file>.gz next to a requested .wasm or .js
// when the client accepts that coding; everything else goes to next.  The
// stored .br/.gz files are never served under their own names.
func precompressed(root http.FileSystem, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if strings.HasSuffix(p, ".gz") || strings.HasSuffix(p, ".br") {
			http.NotFound(w, r)
			return
		}
		ctype := ""
		switch {
		case strings.HasSuffix(p, ".wasm"):
			ctype = "application/wasm"
		case strings.HasSuffix(p, ".js"):
			ctype = "text/javascript; charset=utf-8"
		}
		if ctype == "" || strings.Contains(p, "..") {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Add("Vary", "Accept-Encoding")
		if r.Header.Get("Range") != "" {
			next.ServeHTTP(w, r)
			return
		}
		ae := r.Header.Get("Accept-Encoding")
		for _, v := range []struct{ coding, ext string }{{"br", ".br"}, {"gzip", ".gz"}} {
			if !acceptsEncoding(ae, v.coding) {
				continue
			}
			f, err := root.Open(path.Clean("/" + p + v.ext))
			if err != nil {
				continue
			}
			info, err := f.Stat()
			if err != nil || info.IsDir() {
				f.Close()
				continue
			}
			w.Header().Set("Content-Type", ctype)
			w.Header().Set("Content-Encoding", v.coding)
			w.Header().Set("ETag", fmt.Sprintf(`"%x-%x-%s"`, info.ModTime().UnixNano(), info.Size(), v.coding))
			http.ServeContent(w, r, strings.TrimSuffix(p, v.ext), info.ModTime(), f)
			f.Close()
			return
		}
		next.ServeHTTP(w, r)
	})
}

// noIndex serves files but never directory listings.
func noIndex(root http.FileSystem) http.Handler {
	files := http.FileServer(root)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/") || r.URL.Path == "" {
			http.NotFound(w, r)
			return
		}
		files.ServeHTTP(w, r)
	})
}
