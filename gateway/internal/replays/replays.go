// Package replays indexes the dedicated servers' automatic match recordings
// and serves them safely.
//
// The index is built from the JSON sidecar each recorder writes beside its
// .dxr file.  A request id is looked up in the index; it is never joined to a
// path.  Files are opened through os.Root, so a malformed index entry cannot
// escape the configured replay directory.
package replays

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// DefaultMaxFileBytes caps a single replay served to a browser.
const DefaultMaxFileBytes int64 = 128 << 20

// idRe matches the recorder's file stem: a UTC timestamp, game, level and
// mission digest.  The strict set also keeps request values out of paths.
var idRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$`)

// Player is one final scoreboard row.
type Player struct {
	PNUM     uint8  `json:"pnum"`
	Callsign string `json:"callsign"`
	Score    int32  `json:"score"`
	Kills    int32  `json:"kills"`
	Deaths   int32  `json:"deaths"`
	Team     string `json:"team,omitempty"`
}

// EventCounts summarises the event stream without shipping the binary.
type EventCounts struct {
	Kills    uint32 `json:"kills"`
	Deaths   uint32 `json:"deaths"`
	Weapons  uint32 `json:"weapons"`
	Doors    uint32 `json:"doors"`
	Powerups uint32 `json:"powerups"`
	Chat     uint32 `json:"chat"`
}

// Entry is one recorded match.
type Entry struct {
	ID           string      `json:"id"`
	Game         string      `json:"game"`
	Mission      string      `json:"mission"`
	MissionTitle string      `json:"mission_title"`
	Level        int         `json:"level"`
	Mode         string      `json:"mode"`
	StartedAt    time.Time   `json:"started_at"`
	DurationMS   int64       `json:"duration_ms"`
	LevelSHA256  string      `json:"level_sha256"`
	EndReason    string      `json:"end_reason,omitempty"`
	Truncated    bool        `json:"truncated,omitempty"`
	Players      []Player    `json:"players"`
	Scoreboard   []Player    `json:"scoreboard"`
	EventCounts  EventCounts `json:"event_counts"`
	Size         int64       `json:"size"`
	SHA256       string      `json:"sha256"`
	DownloadURL  string      `json:"download_url"`
	MetadataURL  string      `json:"metadata_url"`

	file string
}

// Config configures a Store.
type Config struct {
	Dir          string `json:"dir"`
	MaxFileBytes int64  `json:"max_file_bytes"`
	// RetentionCount and RetentionMB are used only by Prune.  The dedicated
	// recorder applies its own limits; the gateway mirrors them for the admin
	// "prune now" action.
	RetentionCount int   `json:"retention_count"`
	RetentionMB    int64 `json:"retention_mb"`
}

// Store is a thread-safe index over the replay directory.
type Store struct {
	mu          sync.Mutex
	cfg         Config
	root        *os.Root
	entries     map[string]*Entry
	order       []*Entry
	dirModTime  time.Time
	lastScan    time.Time
	lastScanErr error
}

type sidecar struct {
	ID           string      `json:"id"`
	Game         string      `json:"game"`
	Mission      string      `json:"mission"`
	MissionTitle string      `json:"mission_title"`
	Level        int         `json:"level"`
	Mode         string      `json:"mode"`
	StartedAt    string      `json:"started_at"`
	StartedUnix  int64       `json:"started_unix_ms"`
	DurationMS   int64       `json:"duration_ms"`
	LevelSHA256  string      `json:"level_sha256"`
	EndReason    string      `json:"end_reason"`
	Truncated    bool        `json:"truncated"`
	Players      []Player    `json:"players"`
	Scoreboard   []Player    `json:"scoreboard"`
	EventCounts  EventCounts `json:"event_counts"`
	Replay       struct {
		File   string `json:"file"`
		Size   int64  `json:"size"`
		SHA256 string `json:"sha256"`
	} `json:"replay"`
}

// Open creates the replay directory if needed and indexes it.
func Open(cfg Config) (*Store, error) {
	dir := strings.TrimSpace(cfg.Dir)
	if dir == "" {
		return nil, errors.New("replays: directory is required")
	}
	if cfg.MaxFileBytes <= 0 {
		cfg.MaxFileBytes = DefaultMaxFileBytes
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("replays: %w", err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, fmt.Errorf("replays: %w", err)
	}
	s := &Store{cfg: cfg, root: root, entries: map[string]*Entry{}}
	if err := s.reloadLocked(); err != nil {
		s.root.Close()
		return nil, err
	}
	return s, nil
}

// Close releases the confined directory handle.
func (s *Store) Close() error {
	if s == nil || s.root == nil {
		return nil
	}
	return s.root.Close()
}

// Dir reports the configured directory.
func (s *Store) Dir() string { return s.cfg.Dir }

func (s *Store) reloadLocked() error {
	if s.root == nil {
		return errors.New("replays: store is closed")
	}
	info, err := s.root.Stat(".")
	if err != nil {
		return fmt.Errorf("replays: %w", err)
	}
	entries := map[string]*Entry{}
	var order []*Entry
	dir, err := s.root.Open(".")
	if err != nil {
		return fmt.Errorf("replays: %w", err)
	}
	names, readErr := dir.Readdirnames(-1)
	dir.Close()
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		return fmt.Errorf("replays: %w", readErr)
	}
	for _, name := range names {
		if !strings.HasSuffix(strings.ToLower(name), ".json") {
			continue
		}
		id := strings.TrimSuffix(name, filepath.Ext(name))
		if !idRe.MatchString(id) {
			continue
		}
		entry, err := s.loadEntry(id)
		if err != nil {
			continue
		}
		entries[id] = entry
		order = append(order, entry)
	}
	sort.Slice(order, func(i, j int) bool {
		if !order[i].StartedAt.Equal(order[j].StartedAt) {
			return order[i].StartedAt.After(order[j].StartedAt)
		}
		return order[i].ID > order[j].ID
	})
	s.entries = entries
	s.order = order
	s.dirModTime = info.ModTime()
	s.lastScan = time.Now()
	s.lastScanErr = nil
	_ = readErr
	return nil
}

func (s *Store) loadEntry(id string) (*Entry, error) {
	metaName := id + ".json"
	replayName := id + ".dxr"
	metaInfo, err := s.root.Stat(metaName)
	if err != nil || !metaInfo.Mode().IsRegular() || metaInfo.Size() > 1<<20 {
		return nil, errors.New("unsafe metadata")
	}
	replayInfo, err := s.root.Stat(replayName)
	if err != nil || !replayInfo.Mode().IsRegular() || replayInfo.Size() <= 0 || replayInfo.Size() > s.cfg.MaxFileBytes {
		return nil, errors.New("unsafe replay file")
	}
	f, err := s.root.Open(metaName)
	if err != nil {
		return nil, err
	}
	data, err := io.ReadAll(io.LimitReader(f, 1<<20))
	f.Close()
	if err != nil {
		return nil, err
	}
	var side sidecar
	if err := json.Unmarshal(data, &side); err != nil {
		return nil, err
	}
	if side.ID != "" && side.ID != id {
		return nil, errors.New("metadata id does not match file name")
	}
	if side.Game != "d1" && side.Game != "d2" {
		return nil, errors.New("unknown game")
	}
	if side.Replay.File != "" && side.Replay.File != replayName {
		return nil, errors.New("metadata replay file does not match")
	}
	if side.Replay.Size != 0 && side.Replay.Size != replayInfo.Size() {
		return nil, errors.New("metadata replay size does not match")
	}
	started := time.Time{}
	if side.StartedAt != "" {
		if parsed, err := time.Parse(time.RFC3339, side.StartedAt); err == nil {
			started = parsed.UTC()
		}
	}
	if started.IsZero() && side.StartedUnix > 0 {
		started = time.UnixMilli(side.StartedUnix).UTC()
	}
	if started.IsZero() {
		started = replayInfo.ModTime().UTC()
	}
	if side.Mission == "" || !validSlug(side.Mission) {
		return nil, errors.New("invalid mission")
	}
	if side.Level < 0 || side.Level > 32767 {
		return nil, errors.New("invalid level")
	}
	players := side.Players
	if len(players) == 0 {
		players = side.Scoreboard
	}
	players = sanitisePlayers(players, 64)
	scoreboard := sanitisePlayers(side.Scoreboard, 64)
	if len(scoreboard) == 0 {
		scoreboard = players
	}
	return &Entry{
		ID: id, Game: side.Game, Mission: side.Mission, MissionTitle: cleanText(side.MissionTitle, 96),
		Level: side.Level, Mode: cleanText(side.Mode, 32), StartedAt: started,
		DurationMS: max(0, side.DurationMS), LevelSHA256: cleanHex(side.LevelSHA256),
		EndReason: cleanText(side.EndReason, 32), Truncated: side.Truncated,
		Players: players, Scoreboard: scoreboard,
		EventCounts: side.EventCounts, Size: replayInfo.Size(), SHA256: cleanHex(side.Replay.SHA256),
		DownloadURL: "/api/replays/" + id, MetadataURL: "/api/replays/" + id + "/meta",
		file: replayName,
	}, nil
}

func sanitisePlayers(in []Player, max int) []Player {
	out := make([]Player, 0, min(len(in), max))
	for _, p := range in {
		if len(out) == max {
			break
		}
		p.Callsign = cleanText(p.Callsign, 32)
		if p.Team != "red" && p.Team != "blue" {
			p.Team = ""
		}
		out = append(out, p)
	}
	return out
}

func cleanText(s string, max int) string {
	var b strings.Builder
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
		if b.Len() >= max {
			break
		}
	}
	return b.String()
}

func cleanHex(s string) string {
	if len(s) > 64 {
		s = s[:64]
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F') {
			continue
		}
		return ""
	}
	return strings.ToLower(s)
}

func validSlug(s string) bool {
	if len(s) == 0 || len(s) > 32 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-' {
			continue
		}
		return false
	}
	return true
}

// query filter and pagination.
type ListOptions struct {
	Game    string
	Mission string
	Mode    string
	Query   string
	Limit   int
	Offset  int
}

// List returns a page of entries and the number of matching entries.
func (s *Store) List(opts ListOptions) ([]*Entry, int) {
	s.refresh()
	s.mu.Lock()
	defer s.mu.Unlock()
	if opts.Limit <= 0 || opts.Limit > 100 {
		opts.Limit = 20
	}
	if opts.Offset < 0 {
		opts.Offset = 0
	}
	query := strings.ToLower(strings.TrimSpace(opts.Query))
	matched := make([]*Entry, 0, len(s.order))
	for _, entry := range s.order {
		if opts.Game != "" && entry.Game != opts.Game {
			continue
		}
		if opts.Mission != "" && entry.Mission != opts.Mission {
			continue
		}
		if opts.Mode != "" && entry.Mode != opts.Mode {
			continue
		}
		if query != "" && !strings.Contains(strings.ToLower(entry.Mission+" "+entry.MissionTitle+" "+entry.Mode), query) &&
			!strings.Contains(strings.ToLower(playerNames(entry.Players)), query) {
			continue
		}
		matched = append(matched, entry)
	}
	total := len(matched)
	if opts.Offset >= total {
		return []*Entry{}, total
	}
	end := min(total, opts.Offset+opts.Limit)
	return matched[opts.Offset:end], total
}

func playerNames(players []Player) string {
	names := make([]string, 0, len(players))
	for _, p := range players {
		names = append(names, p.Callsign)
	}
	return strings.Join(names, " ")
}

// Get returns one entry by id.
func (s *Store) Get(id string) (*Entry, bool) {
	if !idRe.MatchString(id) {
		return nil, false
	}
	s.refresh()
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.entries[id]
	if !ok {
		/* A recorder may have finished a file between the mtime check and the
		 * request.  Misses get one authoritative rescan. */
		if err := s.reloadLocked(); err == nil {
			entry, ok = s.entries[id]
		}
	}
	return entry, ok
}

// refresh rescans when the directory changed since the last scan.  New
// recordings then appear without restarting the gateway.
func (s *Store) refresh() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil {
		return
	}
	info, err := s.root.Stat(".")
	if err != nil {
		s.lastScanErr = err
		return
	}
	if info.ModTime().Equal(s.dirModTime) && time.Since(s.lastScan) < 2*time.Second {
		return
	}
	if err := s.reloadLocked(); err != nil {
		s.lastScanErr = err
	}
}

// Delete removes one replay and its sidecar, then reloads the index.
func (s *Store) Delete(id string) error {
	if !idRe.MatchString(id) {
		return errors.New("invalid replay id")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.entries[id]; !ok {
		return os.ErrNotExist
	}
	if err := s.root.Remove(id + ".dxr"); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := s.root.Remove(id + ".json"); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return s.reloadLocked()
}

// Prune deletes the oldest replays until the count and byte limits hold.  The
// newest replay is always kept, even when it alone exceeds the byte limit.
func (s *Store) Prune(maxCount int, maxMB int64) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.reloadLocked(); err != nil {
		return 0, err
	}
	entries := append([]*Entry(nil), s.order...)
	// s.order is newest first; work from oldest.
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].StartedAt.Before(entries[j].StartedAt)
	})
	var total int64
	for _, entry := range entries {
		total += entry.Size + 4096
	}
	remaining := len(entries)
	deleted := 0
	maxBytes := maxMB << 20
	for _, entry := range entries {
		if remaining <= 1 {
			break
		}
		overCount := maxCount > 0 && remaining > maxCount
		overBytes := maxBytes > 0 && total > maxBytes
		if !overCount && !overBytes {
			break
		}
		if err := s.root.Remove(entry.ID + ".dxr"); err != nil && !errors.Is(err, os.ErrNotExist) {
			return deleted, err
		}
		if err := s.root.Remove(entry.ID + ".json"); err != nil && !errors.Is(err, os.ErrNotExist) {
			return deleted, err
		}
		total -= entry.Size + 4096
		remaining--
		deleted++
	}
	if err := s.reloadLocked(); err != nil {
		return deleted, err
	}
	return deleted, nil
}

// Register mounts the public replay API on mux.
func (s *Store) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/replays", s.handleList)
	mux.HandleFunc("GET /api/replays/{id}", s.handleDownload)
	mux.HandleFunc("GET /api/replays/{id}/meta", s.handleMeta)
}

type listResponse struct {
	Replays []*Entry `json:"replays"`
	Total   int      `json:"total"`
	Limit   int      `json:"limit"`
	Offset  int      `json:"offset"`
	HasMore bool     `json:"has_more"`
}

func (s *Store) handleList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	offset, _ := strconv.Atoi(q.Get("offset"))
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	if offset < 0 {
		offset = 0
	}
	entries, total := s.List(ListOptions{
		Game: q.Get("game"), Mission: q.Get("mission"), Mode: q.Get("mode"), Query: q.Get("q"),
		Limit: limit, Offset: offset,
	})
	writeJSON(w, http.StatusOK, listResponse{Replays: entries, Total: total, Limit: limit, Offset: offset,
		HasMore: offset+len(entries) < total})
}

func (s *Store) handleMeta(w http.ResponseWriter, r *http.Request) {
	entry, ok := s.Get(r.PathValue("id"))
	if !ok {
		http.NotFound(w, r)
		return
	}
	writeJSON(w, http.StatusOK, entry)
}

func (s *Store) handleDownload(w http.ResponseWriter, r *http.Request) {
	entry, ok := s.Get(r.PathValue("id"))
	if !ok {
		http.NotFound(w, r)
		return
	}
	f, err := s.root.Open(entry.file)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() != entry.Size || info.Size() > s.cfg.MaxFileBytes {
		http.Error(w, "replay changed on disk", http.StatusConflict)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "application/octet-stream")
	h.Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	h.Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", entry.ID+".dxr"))
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "private, max-age=3600")
	if entry.SHA256 != "" {
		h.Set("ETag", `"`+entry.SHA256+`"`)
	}
	http.ServeContent(w, r, entry.ID+".dxr", info.ModTime(), f)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
