package replays

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type fixture struct {
	ID       string
	Game     string
	Mission  string
	Title    string
	Level    int
	Mode     string
	Started  time.Time
	Duration int64
	Size     int
	Players  []Player
	Bad      bool
}

func writeReplay(t *testing.T, dir string, f fixture) {
	t.Helper()
	id := f.ID
	if id == "" {
		id = "20261208T120000Z-d2-1-abcdef12"
	}
	if f.Game == "" {
		f.Game = "d2"
	}
	if f.Mission == "" {
		f.Mission = "d2"
	}
	if f.Mode == "" {
		f.Mode = "anarchy"
	}
	if f.Started.IsZero() {
		f.Started = time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	}
	if f.Size == 0 {
		f.Size = 512
	}
	body := make([]byte, f.Size)
	copy(body, "DXRPLY01")
	if err := os.WriteFile(filepath.Join(dir, id+".dxr"), body, 0o644); err != nil {
		t.Fatal(err)
	}
	players := f.Players
	if players == nil {
		players = []Player{{PNUM: 1, Callsign: "Pilot", Score: 10, Kills: 2, Deaths: 1}}
	}
	meta := map[string]any{
		"id": id, "game": f.Game, "mission": f.Mission, "mission_title": f.Title,
		"level": f.Level, "mode": f.Mode, "started_at": f.Started.Format(time.RFC3339),
		"started_unix_ms": f.Started.UnixMilli(), "duration_ms": f.Duration,
		"level_sha256": strings.Repeat("ab", 32), "players": players, "scoreboard": players,
		"event_counts": map[string]uint32{"kills": 2, "weapons": 20},
		"replay":       map[string]any{"file": id + ".dxr", "size": len(body), "sha256": strings.Repeat("cd", 32)},
	}
	if f.Bad {
		meta["replay"] = map[string]any{"file": "../escape.dxr", "size": len(body)}
	}
	data, _ := json.Marshal(meta)
	if err := os.WriteFile(filepath.Join(dir, id+".json"), data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func newStore(t *testing.T, cfg Config) (*Store, string) {
	t.Helper()
	dir := t.TempDir()
	if cfg.Dir == "" {
		cfg.Dir = dir
	}
	s, err := Open(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s, dir
}

func TestIndexAndList(t *testing.T) {
	s, dir := newStore(t, Config{})
	writeReplay(t, dir, fixture{ID: "20261208T120000Z-d2-1-aaaaaaaa", Game: "d2", Mode: "anarchy", Started: time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)})
	writeReplay(t, dir, fixture{ID: "20261208T130000Z-d1-2-bbbbbbbb", Game: "d1", Mission: "descent", Mode: "cooperative", Started: time.Date(2026, 12, 8, 13, 0, 0, 0, time.UTC), Players: []Player{{PNUM: 1, Callsign: "Alpha", Score: 3}}})
	entries, total := s.List(ListOptions{})
	if total != 2 || len(entries) != 2 {
		t.Fatalf("list = %d/%d", len(entries), total)
	}
	if entries[0].Game != "d1" {
		t.Fatalf("newest first: %s", entries[0].Game)
	}
	if entries[0].DownloadURL != "/api/replays/20261208T130000Z-d1-2-bbbbbbbb" {
		t.Fatalf("download url %q", entries[0].DownloadURL)
	}
	if got, _ := s.List(ListOptions{Game: "d2"}); len(got) != 1 || got[0].Game != "d2" {
		t.Fatalf("game filter: %+v", got)
	}
	if got, _ := s.List(ListOptions{Query: "alpha"}); len(got) != 1 {
		t.Fatalf("player query: %+v", got)
	}
	page, total := s.List(ListOptions{Limit: 1, Offset: 1})
	if total != 2 || len(page) != 1 || page[0].Game != "d2" {
		t.Fatalf("pagination: %+v total=%d", page, total)
	}
}

func TestDownloadAndMeta(t *testing.T) {
	s, dir := newStore(t, Config{})
	writeReplay(t, dir, fixture{ID: "20261208T120000Z-d2-1-abcdef12", Size: 100})
	mux := http.NewServeMux()
	s.Register(mux)
	server := httptest.NewServer(mux)
	defer server.Close()

	resp, err := http.Get(server.URL + "/api/replays/20261208T120000Z-d2-1-abcdef12")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %d", resp.StatusCode)
	}
	if got := resp.Header.Get("Content-Disposition"); !strings.Contains(got, "attachment") {
		t.Fatalf("disposition %q", got)
	}
	buf := make([]byte, 4)
	if _, err := resp.Body.Read(buf); err != nil || string(buf) != "DXRP" {
		t.Fatalf("body %q err %v", buf, err)
	}

	resp, err = http.Get(server.URL + "/api/replays/20261208T120000Z-d2-1-abcdef12/meta")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var entry Entry
	if err := json.NewDecoder(resp.Body).Decode(&entry); err != nil {
		t.Fatal(err)
	}
	if entry.Game != "d2" || entry.Size != 100 || entry.SHA256 == "" {
		t.Fatalf("meta %+v", entry)
	}

	if resp, _ := http.Get(server.URL + "/api/replays/nope"); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown id status %d", resp.StatusCode)
	}
	if resp, _ := http.Get(server.URL + "/api/replays/../etc/passwd"); resp.StatusCode != http.StatusNotFound && resp.StatusCode != http.StatusMovedPermanently {
		t.Fatalf("traversal status %d", resp.StatusCode)
	}
}

func TestListHTTP(t *testing.T) {
	s, dir := newStore(t, Config{})
	writeReplay(t, dir, fixture{ID: "20261208T120000Z-d2-1-aaaaaaaa", Game: "d2", Mode: "anarchy"})
	writeReplay(t, dir, fixture{ID: "20261208T130000Z-d2-2-bbbbbbbb", Game: "d2", Mode: "cooperative"})
	mux := http.NewServeMux()
	s.Register(mux)
	server := httptest.NewServer(mux)
	defer server.Close()
	resp, err := http.Get(server.URL + "/api/replays?game=d2&limit=1")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out listResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	if out.Total != 2 || len(out.Replays) != 1 || !out.HasMore {
		t.Fatalf("response %+v", out)
	}
}

func TestRejectsUnsafeMetadata(t *testing.T) {
	s, dir := newStore(t, Config{})
	writeReplay(t, dir, fixture{ID: "20261208T120000Z-d2-1-aaaaaaaa", Bad: true})
	if entries, total := s.List(ListOptions{}); total != 0 || len(entries) != 0 {
		t.Fatalf("unsafe sidecar was indexed: %+v", entries)
	}
}

func TestOversizedReplayRejected(t *testing.T) {
	s, dir := newStore(t, Config{MaxFileBytes: 64})
	writeReplay(t, dir, fixture{ID: "20261208T120000Z-d2-1-aaaaaaaa", Size: 1024})
	if _, ok := s.Get("20261208T120000Z-d2-1-aaaaaaaa"); ok {
		t.Fatal("oversized replay indexed")
	}
}

func TestReloadPicksUpNewReplays(t *testing.T) {
	s, dir := newStore(t, Config{})
	if entries, _ := s.List(ListOptions{}); len(entries) != 0 {
		t.Fatal("unexpected entries")
	}
	time.Sleep(20 * time.Millisecond)
	writeReplay(t, dir, fixture{ID: "20261208T120000Z-d2-1-aaaaaaaa"})
	if _, ok := s.Get("20261208T120000Z-d2-1-aaaaaaaa"); !ok {
		t.Fatal("new replay not indexed")
	}
}

func TestDeleteAndPrune(t *testing.T) {
	s, dir := newStore(t, Config{})
	for i := 0; i < 4; i++ {
		id := fmt.Sprintf("20261208T12000%dZ-d2-1-aaaaaaaa", i)
		writeReplay(t, dir, fixture{ID: id, Started: time.Date(2026, 12, 8, 12, i, 0, 0, time.UTC), Size: 1024})
	}
	if deleted, err := s.Prune(2, 0); err != nil || deleted != 2 {
		t.Fatalf("prune deleted=%d err=%v", deleted, err)
	}
	if entries, total := s.List(ListOptions{}); total != 2 || len(entries) != 2 {
		t.Fatalf("after prune %d/%d", len(entries), total)
	}
	if entries, _ := s.List(ListOptions{}); entries[0].ID != "20261208T120003Z-d2-1-aaaaaaaa" || entries[1].ID != "20261208T120002Z-d2-1-aaaaaaaa" {
		t.Fatalf("wrong survivors: %v %v", entries[0].ID, entries[1].ID)
	}
	if err := s.Delete("20261208T120003Z-d2-1-aaaaaaaa"); err != nil {
		t.Fatal(err)
	}
	if _, ok := s.Get("20261208T120003Z-d2-1-aaaaaaaa"); ok {
		t.Fatal("delete did not remove")
	}
	if err := s.Delete("bad/id"); err == nil {
		t.Fatal("invalid id accepted")
	}
}
