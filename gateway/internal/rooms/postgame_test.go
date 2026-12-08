package rooms

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeWrite drops one of the fake dedicated server's control files.
func fakeWrite(t *testing.T, h *harness, id, name, value string) {
	t.Helper()
	dir := filepath.Join(h.work, id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte(value), 0o600); err != nil {
		t.Fatal(err)
	}
}

// finishMatch drives a room through a live round and into the engine's
// intermission, which is where the gateway opens the post-game lobby.
func finishMatch(t *testing.T, h *harness, id string) {
	t.Helper()
	fakeWrite(t, h, id, "players", "2\n")
	fakeWrite(t, h, id, "fake_state", "playing")
	fakeWrite(t, h, id, "scores.json", `[{"slot":1,"name":"Ace","state":"playing","kills":7,"deaths":2},{"slot":2,"name":"Bolt","state":"playing","kills":3,"deaths":5}]`)
	h.m.reapOnce(time.Now())
	fakeWrite(t, h, id, "players", "0\n")
	fakeWrite(t, h, id, "fake_state", "intermission")
	h.m.reapOnce(time.Now())
}

func TestPostGameLobbyRetainedAndRestartable(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.30", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	finishMatch(t, h, resp.ID)

	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	var post bool
	var summary *matchSummary
	if r != nil && r.lobby != nil {
		post = r.lobby.postGame
		summary = r.lobby.summary
	}
	h.m.mu.Unlock()
	if !post {
		t.Fatal("finished match did not open a post-game lobby")
	}
	if summary == nil || summary.Winner != "Ace" || len(summary.Players) != 2 ||
		summary.Players[0].Kills != 7 || summary.Players[1].Deaths != 5 {
		t.Fatalf("post-game summary: %+v", summary)
	}
	// The browser listing is the post-game lobby, not a duplicate live entry.
	listed := 0
	for _, s := range h.reg.Servers() {
		if s.ID == resp.ID {
			listed++
			if s.State != "postgame" || !s.Online {
				t.Fatalf("post-game listing: %+v", s)
			}
		}
	}
	if listed != 1 {
		t.Fatalf("post-game room listed %d times", listed)
	}
	// A newcomer invited after the match can join the kept lobby.
	lc, _, err := dialLobby(t, srv, resp.ID, "Newbie", "", "")
	if err != nil {
		t.Fatal(err)
	}
	st := lc.waitState("post-game lobby", func(ev map[string]any) bool {
		value, ok := ev["post_game"].(bool)
		return ok && value && hasPlayer(ev, "Newbie")
	})
	if st["invite_url"] == "" {
		t.Fatal("post-game lobby carries no invite link")
	}
	// The host launches the next round from the kept lobby.
	code, body, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, "")
	if code != 200 {
		t.Fatalf("post-game start: %d %s", code, raw)
	}
	if body["ws_url"] != "wss://play.example.test/ws/game/"+resp.ID {
		t.Fatalf("post-game start reply: %v", body)
	}
	if ev := lc.next("starting"); ev["ws_url"] == "" {
		t.Fatalf("starting event: %v", ev)
	}
	recorded, err := os.ReadFile(filepath.Join(h.work, resp.ID, "switch_map.json"))
	if err != nil {
		t.Fatalf("switch_map was not called: %v", err)
	}
	if !strings.Contains(string(recorded), `"slug":"d2demo"`) {
		t.Fatalf("switch_map payload: %s", recorded)
	}
	h.m.mu.Lock()
	stillLobby := r.lobby != nil
	h.m.mu.Unlock()
	if stillLobby {
		t.Fatal("post-game lobby stayed open after the next round started")
	}
	if s, ok := h.reg.Get(resp.ID); ok && s.State == "postgame" {
		t.Fatal("post-game listing stayed after the next round started")
	}
	// The server may still report the previous intermission for a moment; the
	// new round must not immediately re-open a post-game lobby from it.
	fakeWrite(t, h, resp.ID, "players", "2\n")
	fakeWrite(t, h, resp.ID, "fake_state", "intermission")
	h.m.reapOnce(time.Now())
	h.m.mu.Lock()
	reopened := r.lobby != nil
	h.m.mu.Unlock()
	if reopened {
		t.Fatal("the previous intermission re-opened a post-game lobby during the next round")
	}
}

func TestPostGameChatBridgesBothWays(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.31", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	finishMatch(t, h, resp.ID)
	lc, _, err := dialLobby(t, srv, resp.ID, "Newbie", "", "")
	if err != nil {
		t.Fatal(err)
	}
	lc.waitState("post-game lobby", func(ev map[string]any) bool {
		value, _ := ev["post_game"].(bool)
		return value
	})

	// In-game chat streams into the lobby with an origin badge.
	fakeWrite(t, h, resp.ID, "chat.json", `{"seq":9,"messages":[{"seq":9,"from":"Ace","text":"gg wp"}]}`)
	h.m.reapOnce(time.Now())
	ev := lc.next("chat")
	if ev["from"] != "Ace" || ev["text"] != "gg wp" || ev["badge"] != "In-Game" || ev["origin"] != "ingame" {
		t.Fatalf("in-game chat bridge: %v", ev)
	}
	// A lobby line reaches the live match's HUD chat as a lobby notice.
	lc.send(`{"type":"chat","text":"one more?"}`)
	waitUntilFile(t, filepath.Join(h.work, resp.ID, "lobby_say.json"))
	raw, err := os.ReadFile(filepath.Join(h.work, resp.ID, "lobby_say.json"))
	if err != nil {
		t.Fatal(err)
	}
	var sent struct {
		Callsign string `json:"callsign"`
		Text     string `json:"text"`
	}
	if err := json.Unmarshal(raw, &sent); err != nil {
		t.Fatal(err)
	}
	if sent.Callsign != "Newbie" || sent.Text != "one more?" {
		t.Fatalf("lobby chat forward: %+v", sent)
	}
}

func waitUntilFile(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("%s was not written", path)
}

func TestPostGameLobbyEndsWhenAbandoned(t *testing.T) {
	h, _ := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4, StartupGraceSec: 1})
	resp, err := h.m.Create(t.Context(), "198.51.100.32", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	finishMatch(t, h, resp.ID)
	h.m.reapOnce(time.Now().Add(3 * time.Second))
	h.m.mu.Lock()
	_, ok := h.m.rooms[resp.ID]
	h.m.mu.Unlock()
	if ok {
		t.Fatal("abandoned post-game lobby kept the room forever")
	}
}
