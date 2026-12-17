// Package server serves the local mine editor and its mission files.
package server

import (
	"bytes"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	hogLimit        = 64 << 20
	descriptorLimit = 64 << 10
	bodyLimit       = (hogLimit+2)/3*4 + 6*descriptorLimit + 4096
	stageLimit      = 8
	stageByteLimit  = hogLimit + descriptorLimit
)

var (
	slugPattern    = regexp.MustCompile(`^[a-z0-9_-]{1,32}$`)
	levelPattern   = regexp.MustCompile(`^[a-z0-9_-]{1,8}\.(rdl|rl2)$`)
	hogPattern     = regexp.MustCompile(`^[a-z0-9_-]{1,8}\.hog$`)
	stageIDPattern = regexp.MustCompile(`^[a-f0-9]{32}$`)
	invalid        = errors.New("invalid mission")
)

type Config struct {
	WebDir, AssetsDir, WasmDir, SharewareDir, MapsDir, MissionsDir string
	D1RetailDir, D2RetailDir                                       string
}

var retailNames = map[string][]string{
	"d1": {"descent.hog", "descent.pig"},
	"d2": {"descent2.hog", "descent2.ham", "groupa.pig", "water.pig", "fire.pig",
		"ice.pig", "alien1.pig", "alien2.pig", "descent2.s11", "descent2.s22"},
}

var sharewareNames = map[string][]string{
	"d1": retailNames["d1"],
	"d2": {"d2demo.hog", "d2demo.ham", "d2demo.pig"},
}

type metadata struct {
	Slug      string    `json:"slug"`
	Game      string    `json:"game"`
	Title     string    `json:"title"`
	Modified  time.Time `json:"modified"`
	Published bool      `json:"published"`
}

type payload struct {
	Game       string `json:"game"`
	Descriptor string `json:"descriptor"`
	HOG        []byte `json:"hog"`
}

type stagedBundle struct {
	payload
	HOGName        string `json:"hogName"`
	DescriptorName string `json:"descriptorName"`
}

type stagedEntry struct {
	id     string
	bundle stagedBundle
}

func (b stagedBundle) size() int {
	return len(b.HOG) + len(b.Descriptor)
}

type store struct {
	cfg         Config
	mu          sync.RWMutex
	stageMu     sync.Mutex
	staged      []stagedEntry
	stagedBytes int
}

func LoopbackAddress(addr string) bool {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	number, err := strconv.ParseUint(port, 10, 16)
	return err == nil && strconv.FormatUint(number, 10) == port && net.ParseIP(host).IsLoopback()
}

func New(cfg Config) http.Handler {
	s := &store{cfg: cfg}
	static := http.NewServeMux()
	static.Handle("/game/", mounted("/game/", cfg.WasmDir))
	static.Handle("/shareware/", mounted("/shareware/", cfg.SharewareDir))
	static.HandleFunc("GET /retail/{game}/{file}", s.retailFile)
	if cfg.AssetsDir != "" {
		static.Handle("/assets/", http.FileServer(http.Dir(cfg.AssetsDir)))
		for _, file := range []string{"map_parser.js", "settings.js", "shareware.js", "zip.js"} {
			static.HandleFunc("/play/"+file, func(w http.ResponseWriter, r *http.Request) {
				http.ServeFile(w, r, filepath.Join(cfg.AssetsDir, file))
			})
		}
	}
	static.Handle("/", mounted("/", cfg.WebDir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Reject DNS-rebinding Host headers and browser requests from other origins.
		host := r.Host
		if value, _, err := net.SplitHostPort(host); err == nil {
			host = value
		}
		if !net.ParseIP(strings.Trim(host, "[]")).IsLoopback() && !strings.EqualFold(host, "localhost") {
			http.Error(w, "loopback host required", http.StatusForbidden)
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" && origin != "http://"+r.Host {
			http.Error(w, "same-origin requests required", http.StatusForbidden)
			return
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		// Editor scripts change while it runs; make the browser revalidate instead of guessing freshness.
		w.Header().Set("Cache-Control", "no-cache")
		// Validate API slugs before ServeMux can normalize the path.
		if route, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/playtest/"); ok {
			switch {
			case route == "stage":
				s.stagePlaytest(w, r)
			case strings.HasPrefix(route, "staged/"):
				s.stagedPlaytest(w, r, strings.TrimPrefix(route, "staged/"))
			default:
				s.playtestAssets(w, r, route)
			}
			return
		}
		if r.URL.Path == "/api" || strings.HasPrefix(r.URL.Path, "/api/") {
			s.api(w, r)
			return
		}
		static.ServeHTTP(w, r)
	})
}

func (s *store) stagePlaytest(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPost {
		method(w, "POST")
		return
	}
	var bundle stagedBundle
	if !decodeUpload(w, r, &bundle) {
		return
	}
	if !hogPattern.MatchString(bundle.HOGName) ||
		bundle.DescriptorName != strings.TrimSuffix(bundle.HOGName, ".hog")+extension(bundle.Game) {
		http.Error(w, "expected matching safe HOG and descriptor filenames", http.StatusBadRequest)
		return
	}
	if err := validate(bundle.payload); err != nil {
		storageError(w, err)
		return
	}
	var randomID [16]byte
	if _, err := rand.Read(randomID[:]); err != nil {
		http.Error(w, "could not generate a playtest ID", http.StatusInternalServerError)
		return
	}
	id := hex.EncodeToString(randomID[:])
	size := bundle.size()
	s.stageMu.Lock()
	for len(s.staged) >= stageLimit || s.stagedBytes+size > stageByteLimit {
		s.stagedBytes -= s.staged[0].bundle.size()
		s.staged = slices.Delete(s.staged, 0, 1)
	}
	s.staged = append(s.staged, stagedEntry{id, bundle})
	s.stagedBytes += size
	s.stageMu.Unlock()
	jsonResponse(w, map[string]string{"id": id})
}

func (s *store) stagedPlaytest(w http.ResponseWriter, r *http.Request, id string) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodGet {
		method(w, "GET")
		return
	}
	if stageIDPattern.MatchString(id) {
		s.stageMu.Lock()
		index := slices.IndexFunc(s.staged, func(entry stagedEntry) bool { return entry.id == id })
		if index >= 0 {
			bundle := s.staged[index].bundle
			s.stageMu.Unlock()
			jsonResponse(w, bundle)
			return
		}
		s.stageMu.Unlock()
	}
	http.NotFound(w, r)
}

func (s *store) retailFiles(game string) map[string]string {
	dir := s.cfg.D1RetailDir
	if game == "d2" {
		dir = s.cfg.D2RetailDir
	}
	files := make(map[string]string)
	if dir == "" || retailNames[game] == nil {
		return files
	}
	entries, _ := os.ReadDir(dir)
	for _, entry := range entries {
		name := strings.ToLower(entry.Name())
		if slices.Contains(retailNames[game], name) && entry.Type().IsRegular() {
			files[name] = filepath.Join(dir, entry.Name())
		}
	}
	return files
}

func (s *store) retailFile(w http.ResponseWriter, r *http.Request) {
	file := s.retailFiles(r.PathValue("game"))[r.PathValue("file")]
	if file == "" {
		http.NotFound(w, r)
		return
	}
	http.ServeFile(w, r, file)
}

func (s *store) playtestAssets(w http.ResponseWriter, r *http.Request, game string) {
	if r.Method != http.MethodGet {
		method(w, "GET")
		return
	}
	if sharewareNames[game] == nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	engine := game + "x-rebirth"
	if s.cfg.WasmDir == "" {
		http.Error(w, "Configure a WASM engine directory with -wasm-dir.", http.StatusServiceUnavailable)
		return
	}
	for _, suffix := range []string{".js", ".wasm"} {
		if _, err := regular(filepath.Join(s.cfg.WasmDir, engine, engine+suffix)); err != nil {
			http.Error(w, "Build the "+engine+" WASM engine into -wasm-dir.", http.StatusServiceUnavailable)
			return
		}
	}
	prefix := "/retail/" + game + "/"
	data := make(map[string]string)
	files := s.retailFiles(game)
	for _, name := range retailNames[game] {
		if files[name] != "" {
			data[name] = prefix + name
		}
	}
	retail := len(data) == len(retailNames[game])
	if game == "d2" {
		retail = len(data) >= len(retailNames[game])-1 && (data["descent2.s11"] != "" || data["descent2.s22"] != "")
		for _, name := range retailNames[game][:8] {
			retail = retail && data[name] != ""
		}
	}
	if !retail {
		clear(data)
		for _, name := range sharewareNames[game] {
			if s.cfg.SharewareDir == "" {
				http.Error(w, "Configure local "+game+" game data for playtest.", http.StatusServiceUnavailable)
				return
			}
			if _, err := regular(filepath.Join(s.cfg.SharewareDir, game, name)); err != nil {
				http.Error(w, "Configure local "+game+" game data for playtest. Missing "+name+".", http.StatusServiceUnavailable)
				return
			}
			data[name] = "/shareware/" + game + "/" + name
		}
	}
	jsonResponse(w, struct {
		Script string            `json:"script"`
		Data   map[string]string `json:"data"`
	}{"/game/" + engine + "/" + engine + ".js", data})
}

func mounted(prefix, dir string) http.Handler {
	if dir == "" {
		return http.NotFoundHandler()
	}
	return http.StripPrefix(strings.TrimSuffix(prefix, "/"), http.FileServer(http.Dir(dir)))
}

func extension(game string) string {
	if game == "d1" {
		return ".msn"
	}
	return ".mn2"
}

func jsonResponse(w http.ResponseWriter, data any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(data)
}

func method(w http.ResponseWriter, allow string) {
	w.Header().Set("Allow", allow)
	http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
}

func storageError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, os.ErrNotExist):
		http.Error(w, "map not found", http.StatusNotFound)
	case errors.Is(err, invalid):
		http.Error(w, err.Error(), http.StatusBadRequest)
	default:
		log.Printf("mission storage: %v", err)
		http.Error(w, "mission storage operation failed", http.StatusInternalServerError)
	}
}

func (s *store) api(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.EscapedPath() == "/api/maps" {
		if r.Method != http.MethodGet {
			method(w, "GET")
			return
		}
		s.mu.RLock()
		defer s.mu.RUnlock()
		maps, err := s.list()
		if err != nil {
			storageError(w, err)
			return
		}
		jsonResponse(w, maps)
		return
	}

	tail, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/maps/")
	slug, action, _ := strings.Cut(tail, "/")
	if !ok || !slugPattern.MatchString(slug) || !filepath.IsLocal(slug+".hog") || (tail != slug && action != "publish") {
		http.Error(w, "invalid map path or slug", http.StatusBadRequest)
		return
	}
	if action == "publish" {
		if r.Method != http.MethodPost {
			method(w, "POST")
			return
		}
		s.publish(w, slug)
		return
	}

	switch r.Method {
	case http.MethodGet:
		s.mu.RLock()
		defer s.mu.RUnlock()
		query := r.URL.Query()
		meta, data, err := readMission(s.cfg.MapsDir, slug, query.Has("hog") || query.Has("bundle"))
		if err != nil {
			storageError(w, err)
			return
		}
		if query.Has("hog") {
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("Content-Disposition", `attachment; filename="`+slug+`.hog"`)
			w.Write(data.HOG)
			return
		}
		meta.Published = s.published(meta)
		jsonResponse(w, struct {
			metadata
			Descriptor string `json:"descriptor"`
			HOGURL     string `json:"hogUrl"`
			HOG        []byte `json:"hog,omitempty"`
		}{meta, data.Descriptor, "/api/maps/" + slug + "?hog", data.HOG})
	case http.MethodPut:
		s.save(w, r, slug)
	case http.MethodDelete:
		s.mu.Lock()
		defer s.mu.Unlock()
		if _, err := os.Stat(s.cfg.MapsDir); err != nil {
			storageError(w, err)
			return
		}
		if err := replace(s.cfg.MapsDir, slug, nil); err != nil {
			storageError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	default:
		method(w, "GET, PUT, DELETE")
	}
}

func (s *store) list() ([]metadata, error) {
	result := []metadata{}
	entries, err := os.ReadDir(s.cfg.MapsDir)
	if errors.Is(err, os.ErrNotExist) {
		return result, nil
	}
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		slug, ok := strings.CutSuffix(entry.Name(), ".hog")
		if !ok || !slugPattern.MatchString(slug) {
			continue
		}
		meta, _, err := readMission(s.cfg.MapsDir, slug, false)
		if err == nil {
			meta.Published = s.published(meta)
			result = append(result, meta)
		}
	}
	return result, nil
}

func (s *store) published(meta metadata) bool {
	other, _, err := readMission(s.cfg.MissionsDir, meta.Slug, false)
	return err == nil && other.Game == meta.Game
}

func decodeUpload(w http.ResponseWriter, r *http.Request, data any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, bodyLimit))
	err := decoder.Decode(data)
	if err == nil {
		var extra any
		if err = decoder.Decode(&extra); err == io.EOF {
			err = nil
		} else if err == nil {
			err = invalid
		}
	}
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			http.Error(w, "mission upload is too large", http.StatusRequestEntityTooLarge)
		} else {
			http.Error(w, "expected JSON with game, descriptor, and base64 hog", http.StatusBadRequest)
		}
		return false
	}
	return true
}

func (s *store) save(w http.ResponseWriter, r *http.Request, slug string) {
	var data payload
	if !decodeUpload(w, r, &data) {
		return
	}
	if err := validate(data); err != nil {
		storageError(w, err)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := replace(s.cfg.MapsDir, slug, &data); err != nil {
		storageError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *store) publish(w http.ResponseWriter, slug string) {
	if slug[0] == '-' || slug[0] == '_' {
		http.Error(w, "gateway mission slugs must begin with a letter or number", http.StatusConflict)
		return
	}
	if slug == "descent" || slug == "d2" || slug == "d2demo" {
		http.Error(w, "slug is reserved for a built-in campaign", http.StatusConflict)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, data, err := readMission(s.cfg.MapsDir, slug, true)
	if err == nil {
		err = validate(data)
	}
	if err == nil {
		err = replace(s.cfg.MissionsDir, slug, &data)
	}
	if err != nil {
		storageError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func missionLine(line string) (key, value string) {
	key, value, _ = strings.Cut(strings.SplitN(line, ";", 2)[0], "=")
	return strings.ToLower(strings.TrimSpace(key)), strings.TrimSpace(value)
}

func titleOf(descriptor string) string {
	key, title := missionLine(strings.SplitN(descriptor, "\n", 2)[0])
	if key != "name" {
		return ""
	}
	return title
}

func validate(data payload) error {
	if data.Game != "d1" && data.Game != "d2" {
		return fmt.Errorf("%w: game must be d1 or d2", invalid)
	}
	if len(data.Descriptor) > descriptorLimit || titleOf(data.Descriptor) == "" {
		return fmt.Errorf("%w: descriptor must begin with a name", invalid)
	}
	hog := data.HOG
	if len(hog) > hogLimit || !bytes.HasPrefix(hog, []byte("DHF")) {
		return fmt.Errorf("%w: expected a Descent HOG", invalid)
	}
	levels := map[string]bool{}
	for rest := hog[3:]; len(rest) != 0; {
		if len(rest) < 17 {
			return fmt.Errorf("%w: truncated HOG header", invalid)
		}
		name, _, _ := strings.Cut(string(rest[:13]), "\x00")
		size := uint64(binary.LittleEndian.Uint32(rest[13:17]))
		rest = rest[17:]
		if size > uint64(len(rest)) {
			return fmt.Errorf("%w: truncated HOG entry", invalid)
		}
		name = strings.ToLower(name)
		if levelPattern.MatchString(name) && bytes.HasPrefix(rest[:size], []byte("LVLP")) {
			levels[name] = true
		}
		rest = rest[size:]
	}
	lines := strings.Split(data.Descriptor, "\n")
	for i, line := range lines {
		key, value := missionLine(line)
		if key != "num_levels" {
			continue
		}
		count, err := strconv.Atoi(value)
		if err != nil || count < 1 || count > 100 || count >= len(lines)-i {
			break
		}
		suffix := ".rl2"
		if data.Game == "d1" {
			suffix = ".rdl"
		}
		for _, entry := range lines[i+1 : i+1+count] {
			fields := strings.Fields(strings.SplitN(entry, ";", 2)[0])
			if len(fields) != 1 {
				return fmt.Errorf("%w: invalid descriptor level name", invalid)
			}
			name := strings.ToLower(fields[0])
			if !strings.HasSuffix(name, suffix) || !levels[name] {
				return fmt.Errorf("%w: level %q is missing from the HOG or uses the wrong game format", invalid, name)
			}
		}
		return nil
	}
	return fmt.Errorf("%w: descriptor needs a valid num_levels record", invalid)
}

func regular(path string) (os.FileInfo, error) {
	info, err := os.Lstat(path)
	if err == nil && !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", path)
	}
	return info, err
}

func readMission(dir, slug string, loadHOG bool) (metadata, payload, error) {
	var meta metadata
	var data payload
	hogPath := filepath.Join(dir, slug+".hog")
	hogInfo, err := regular(hogPath)
	if err != nil {
		return meta, data, err
	}
	if hogInfo.Size() > hogLimit {
		return meta, data, invalid
	}
	for _, game := range []string{"d1", "d2"} {
		path := filepath.Join(dir, slug+extension(game))
		info, err := regular(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return meta, data, err
		}
		if info.Size() > descriptorLimit {
			return meta, data, invalid
		}
		descriptor, err := os.ReadFile(path)
		if err != nil {
			return meta, data, err
		}
		data.Game, data.Descriptor = game, string(descriptor)
		if loadHOG {
			data.HOG, err = os.ReadFile(hogPath)
			if err != nil {
				return meta, data, err
			}
		}
		meta = metadata{Slug: slug, Game: game, Title: titleOf(data.Descriptor), Modified: info.ModTime()}
		return meta, data, nil
	}
	return meta, data, os.ErrNotExist
}

// replace stages and flushes every new file before updating public paths.
// Readers of the editor API share its lock. Each public file is replaced by
// rename, with the descriptor installed last so a new mission is discoverable
// only after its HOG exists. Backups allow rollback on filesystem errors.
func replace(dir, slug string, data *payload) (result error) {
	if data != nil {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
	}
	type change struct {
		path, staged, backup string
		applied              bool
	}
	var changes []change
	defer func() {
		for i := len(changes) - 1; i >= 0; i-- {
			c := changes[i]
			if result != nil && c.applied {
				var err error
				if c.backup != "" {
					err = os.Rename(c.backup, c.path)
				} else {
					err = os.Remove(c.path)
				}
				if err != nil {
					result = errors.Join(result, fmt.Errorf("rollback %s (backup %s): %w", c.path, c.backup, err))
					continue
				}
			}
			for _, path := range []string{c.staged, c.backup} {
				if path != "" {
					os.Remove(path)
				}
			}
		}
	}()
	suffixes := []string{".msn", ".mn2", ".hog"}
	if data != nil {
		other := ".msn"
		if data.Game == "d1" {
			other = ".mn2"
		}
		suffixes = []string{other, ".hog", extension(data.Game)}
	}
	for _, suffix := range suffixes {
		changes = append(changes, change{path: filepath.Join(dir, slug+suffix)})
		c := &changes[len(changes)-1]
		if previous, err := regular(c.path); err == nil {
			old, err := os.ReadFile(c.path)
			if err != nil {
				return err
			}
			c.backup, err = stage(dir, old)
			if err != nil {
				return err
			}
			if err := os.Chtimes(c.backup, previous.ModTime(), previous.ModTime()); err != nil {
				return err
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if data != nil {
			var err error
			switch suffix {
			case ".hog":
				c.staged, err = stage(dir, data.HOG)
			case extension(data.Game):
				c.staged, err = stage(dir, []byte(data.Descriptor))
			}
			if err != nil {
				return err
			}
		}
	}
	found := false
	for i := range changes {
		c := &changes[i]
		var err error
		switch {
		case c.staged != "":
			err = os.Rename(c.staged, c.path)
		case c.backup != "":
			err = os.Remove(c.path)
		default:
			continue
		}
		if err != nil {
			return err
		}
		c.applied, found = true, true
	}
	if !found {
		return os.ErrNotExist
	}
	return nil
}

func stage(dir string, data []byte) (string, error) {
	f, err := os.CreateTemp(dir, ".editor-*")
	if err != nil {
		return "", err
	}
	if err = f.Chmod(0o644); err == nil {
		_, err = f.Write(data)
	}
	if err == nil {
		err = f.Sync()
	}
	err = errors.Join(err, f.Close())
	if err != nil {
		os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}
