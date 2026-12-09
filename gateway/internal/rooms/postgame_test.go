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

// A room whose match is running seats a read-only lobby: it reports the
// "playing" phase, refuses every settings, start and close request, and becomes
// the post-game lobby, keeping its members, when the match ends.
func TestLiveMatchLobbyIsReadOnlyThenBecomesPostGame(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.31", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	fakeWrite(t, h, resp.ID, "players", "2\n")
	fakeWrite(t, h, resp.ID, "fake_state", "playing")
	h.m.reapOnce(time.Now())

	lc, _, err := dialLobby(t, srv, resp.ID, "Ace", "", resp.HostToken)
	if err != nil {
		t.Fatalf("lobby socket on a live room: %v", err)
	}
	lc.send(`{"type":"auth","host_token":"` + resp.HostToken + `"}`)
	st := lc.waitState("playing lobby", func(ev map[string]any) bool { return ev["state"] == "playing" && hasPlayer(ev, "Ace") })
	if st["invite_url"] == "" {
		t.Fatal("live lobby carries no invite link")
	}
	if _, ok := st["post_game"]; ok {
		t.Fatalf("live lobby claims to be post-game: %v", st)
	}
	// The listing stays the polled live server, not a lobby override.
	if s, ok := h.reg.Get(resp.ID); ok && (s.State == "lobby" || s.State == "postgame") {
		t.Fatalf("live lobby replaced the live listing: %+v", s)
	}
	// Nothing about the match can be changed, by the host or anyone else.
	for _, c := range []struct{ method, path, body string }{
		{"PATCH", "/api/rooms/" + resp.ID, `{"kill_goal":5}`},
		{"PATCH", "/api/rooms/" + resp.ID, `{"mission":"adak"}`},
		{"POST", "/api/rooms/" + resp.ID + "/start", ""},
		{"POST", "/api/rooms/" + resp.ID + "/close", ""},
	} {
		if code, _, raw := api(t, srv, c.method, c.path, resp.HostToken, c.body); code != 409 {
			t.Fatalf("%s %s on a live match: %d %s, want 409", c.method, c.path, code, raw)
		}
	}
	for _, typ := range []string{"start", "settings", "rename", "switch_map", "patch"} {
		lc.send(`{"type":"` + typ + `","name":"x","kill_goal":9}`)
		if ev := lc.next("error"); ev["message"] == "" {
			t.Fatalf("%s message got no refusal: %v", typ, ev)
		}
	}
	h.m.mu.Lock()
	kg := h.m.rooms[resp.ID].lobby.v.killGoal
	h.m.mu.Unlock()
	if kg == 5 {
		t.Fatal("a refused request changed the settings")
	}
	// The match ends: the same socket sees the post-game lobby with its roster.
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "intermission")
	h.m.reapOnce(time.Now())
	lc.waitState("post-game lobby", func(ev map[string]any) bool {
		return ev["state"] == "postgame" && ev["post_game"] == true && hasPlayer(ev, "Ace")
	})
	if code, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); code != 200 {
		t.Fatalf("post-game start after the live lobby: %d %s", code, raw)
	}
}

func TestLiveMatchLobbyEndsWithItsRoom(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.32", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	fakeWrite(t, h, resp.ID, "players", "2\n")
	fakeWrite(t, h, resp.ID, "fake_state", "playing")
	h.m.reapOnce(time.Now())
	lc, _, err := dialLobby(t, srv, resp.ID, "Ace", "", "")
	if err != nil {
		t.Fatalf("lobby socket on a live room: %v", err)
	}
	lc.waitState("playing lobby", func(ev map[string]any) bool { return ev["state"] == "playing" })
	// The last member leaving drops the live lobby; the room itself stays.
	_ = lc.conn.Close(1000, "bye")
	deadline := time.Now().Add(5 * time.Second)
	for {
		h.m.mu.Lock()
		r := h.m.rooms[resp.ID]
		gone := r != nil && r.lobby == nil
		h.m.mu.Unlock()
		if gone {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("empty live lobby was kept")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, _, err := dialLobby(t, srv, "nosuchroom", "Ace", "", ""); err == nil {
		t.Fatal("lobby socket accepted for an unknown room")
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
	// The host's re-seat window is ten seconds; a one-second startup grace must
	// not reap the lobby inside it.
	h.m.reapOnce(time.Now().Add(12 * time.Second))
	h.m.mu.Lock()
	_, ok := h.m.rooms[resp.ID]
	h.m.mu.Unlock()
	if !ok {
		t.Fatal("post-game lobby reaped inside the host's re-seat window")
	}
	h.m.reapOnce(time.Now().Add(minPostGameGrace + time.Second))
	h.m.mu.Lock()
	_, ok = h.m.rooms[resp.ID]
	h.m.mu.Unlock()
	if ok {
		t.Fatal("abandoned post-game lobby kept the room forever")
	}
}

func TestLiveMatchLobbyRejectsKick(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.32", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	fakeWrite(t, h, resp.ID, "players", "2\n")
	fakeWrite(t, h, resp.ID, "fake_state", "playing")
	h.m.reapOnce(time.Now())
	gc, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatalf("guest lobby socket on a live room: %v", err)
	}
	gc.waitState("guest seated", func(ev map[string]any) bool { return hasPlayer(ev, "Guest") })
	if code, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/kick", resp.HostToken, `{"callsign":"Guest"}`); code != 409 {
		t.Fatalf("kick on a live match: %d %s, want 409", code, raw)
	}
	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	seated := r != nil && r.lobby != nil && len(r.lobby.members) == 1
	h.m.mu.Unlock()
	if !seated {
		t.Fatal("a rejected kick removed the room or the seated guest")
	}
}

// The phase comes from the match lifecycle, not from the process being up: a
// server still waiting_for_players has no match to watch or rejoin.
func TestWaitingServerOffersNoLiveLobby(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.33", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	h.m.reapOnce(time.Now())
	if _, _, err := dialLobby(t, srv, resp.ID, "Ace", "", ""); err == nil {
		t.Fatal("a room that is only waiting_for_players accepted a live lobby socket")
	}
	if code, _, _ := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/host-token", resp.HostToken, ""); code != 409 {
		t.Fatalf("host-token on a waiting server: %d, want 409", code)
	}
	fakeWrite(t, h, resp.ID, "players", "2\n")
	fakeWrite(t, h, resp.ID, "fake_state", "playing")
	h.m.reapOnce(time.Now())
	lc, _, err := dialLobby(t, srv, resp.ID, "Ace", "", "")
	if err != nil {
		t.Fatalf("lobby socket once the match is playing: %v", err)
	}
	lc.waitState("playing lobby", func(ev map[string]any) bool { return ev["state"] == "playing" })
}

// A host returning before the first reap gets a host token for a live room and
// for a short round that already ended: the exchange resolves the phase like the
// lobby socket does, instead of answering 409.
func TestHostTokenResolvesPhaseBeforeReap(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, _ := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	if status, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); status != 200 {
		t.Fatalf("start: %d %s", status, raw)
	}
	fakeWrite(t, h, resp.ID, "players", "2\n")
	fakeWrite(t, h, resp.ID, "fake_state", "playing")
	if code, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/host-token", resp.HostToken, ""); code != 200 {
		t.Fatalf("host-token for a live room before the first reap: %d %s", code, raw)
	}
	fakeWrite(t, h, resp.ID, "ever_occupied", "true")
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	h.m.reapOnce(time.Now())
	requirePostGame(t, h, resp.ID)
	if code, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/host-token", resp.HostToken, ""); code != 200 {
		t.Fatalf("host-token for a finished room: %d %s", code, raw)
	}
}

// A later round that starts and ends between polls leaves neither wasLive nor
// occupied; the returning host's handshake still reaches the post-game lobby
// without waiting out the startup grace.
func TestLaterRoundReturnHandshakeWithoutGrace(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, _ := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	if status, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); status != 200 {
		t.Fatalf("start: %d %s", status, raw)
	}
	finishMatch(t, h, resp.ID)
	requirePostGame(t, h, resp.ID)
	gc, _, err := dialLobby(t, srv, resp.ID, "Newbie", "", "")
	if err != nil {
		t.Fatal(err)
	}
	gc.waitState("post-game lobby", func(ev map[string]any) bool { return hasPlayer(ev, "Newbie") })
	if status, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); status != 200 {
		t.Fatalf("next round start: %d %s", status, raw)
	}
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	lc, _, err := dialLobby(t, srv, resp.ID, "Hostie", "", resp.HostToken)
	if err != nil {
		t.Fatalf("returning host's handshake after a short later round: %v", err)
	}
	lc.waitState("post-game lobby", func(ev map[string]any) bool { return ev["state"] == "postgame" })
	requirePostGame(t, h, resp.ID)
}
