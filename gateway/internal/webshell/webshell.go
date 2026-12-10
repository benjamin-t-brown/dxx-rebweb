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
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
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
		game := http.StripPrefix("/game/", noIndex(http.Dir(cfg.WasmDir)))
		mux.HandleFunc("GET /game/", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-cache")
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
		servePage := func(w http.ResponseWriter, r *http.Request) {
			if page == nil {
				files.ServeHTTP(w, r)
				return
			}
			w.Header().Set("Cache-Control", "no-cache")
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("ETag", `"`+page.etag+`"`)
			http.ServeContent(w, r, "index.html", time.Time{}, bytes.NewReader(page.body))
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
var shellFiles = []string{"shell.js", "shell.css", "missions.js", "zip.js", "shareware.js", "vote.js", "browser.js", "replay.js", "settings.js", "map_parser.js", "map_preview.js"}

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
	sum := sha256.Sum256([]byte(body))
	return &indexPage{body: []byte(body), etag: hex.EncodeToString(sum[:])[:16]}, nil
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
