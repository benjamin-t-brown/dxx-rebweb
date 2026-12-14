package rooms

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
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

// fakeFinal is the result file a single-session engine leaves behind.
const fakeFinal = `{"reason":"kill goal","mission":"d2demo","title":"Descent 2 Demo","level":1,"players":[` +
	`{"slot":1,"name":"Ace","state":"playing","kills":7,"deaths":2,"team":null},` +
	`{"slot":2,"name":"Bolt","state":"playing","kills":3,"deaths":5,"team":null}]}`

// endFakeSession ends the room's fake engine the way a single-session engine
// ends its match: it writes its result file, if any, and exits.
func endFakeSession(t *testing.T, h *harness, id, final string) {
	t.Helper()
	h.m.mu.Lock()
	var exited chan struct{}
	if r := h.m.rooms[id]; r != nil {
		exited = r.exited
	}
	h.m.mu.Unlock()
	if final != "" {
		fakeWrite(t, h, id, "state/final.json", final)
	}
	fakeWrite(t, h, id, "exit_now", "")
	select {
	case <-exited:
	case <-time.After(5 * time.Second):
		t.Fatal("the fake engine did not exit")
	}
}

// finishMatch drives a room through a live match and its end: the engine
// exits, which is where the gateway opens the post-game lobby.
func finishMatch(t *testing.T, h *harness, id string) {
	t.Helper()
	fakeWrite(t, h, id, "players", "2\n")
	fakeWrite(t, h, id, "fake_state", "playing")
	h.m.reapOnce(time.Now())
	endFakeSession(t, h, id, fakeFinal)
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
	code, body, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken)
	if code != http.StatusAccepted || body["countdown"] != float64(3) {
		t.Fatalf("post-game start: %d %s", code, raw)
	}
	if ev := lc.next("starting"); ev["ws_url"] != "wss://play.example.test/ws/game/"+resp.ID {
		t.Fatalf("starting event: %v", ev)
	}
	// The next game is a fresh process, not a switch on the finished one.
	if _, err := os.Stat(filepath.Join(h.work, resp.ID, "switch_map.json")); err == nil {
		t.Fatal("post-game Start switched the finished server instead of spawning a new one")
	}
	if _, err := os.Stat(filepath.Join(h.work, resp.ID, "state", "final.json")); err == nil {
		t.Fatal("the finished game's result file survived into the next game")
	}
	cfg, err := os.ReadFile(filepath.Join(h.work, resp.ID, "server.json"))
	if err != nil || !strings.Contains(string(cfg), `"single_session": true`) {
		t.Fatalf("next game's server.json: %v %s", err, cfg)
	}
	h.m.mu.Lock()
	stillLobby := r.lobby != nil
	up := r.registered && r.proc != nil
	h.m.mu.Unlock()
	if stillLobby {
		t.Fatal("post-game lobby stayed open after the next game started")
	}
	if !up {
		t.Fatal("the next game's server is not registered")
	}
	if s, ok := h.reg.Get(resp.ID); ok && s.State == "postgame" {
		t.Fatal("post-game listing stayed after the next game started")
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
	if s, ok := h.reg.Get(resp.ID); !ok || !s.Room || s.State == "lobby" || s.State == "postgame" {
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
	// The engine may report playing with zero players for one status sample.
	// Keep the room and socket until the engine process ends the game.
	fakeWrite(t, h, resp.ID, "players", "0\n")
	h.m.reapOnce(time.Now())
	if !roomExists(h, resp.ID) || roomInPostGame(h, resp.ID) {
		t.Fatal("a transient empty playing status ended the room or match")
	}
	endFakeSession(t, h, resp.ID, fakeFinal)
	h.m.reapOnce(time.Now())
	lc.waitState("post-game lobby", func(ev map[string]any) bool {
		return ev["state"] == "postgame" && ev["post_game"] == true && hasPlayer(ev, "Ace")
	})
	if code, _, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken); code != http.StatusAccepted {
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

// openPostGameLobby finishes round one and seats a newcomer in the post-game
// lobby.  The engine's ever_occupied latch from round one is set, as it stays
// for the life of the process.
func openPostGameLobby(t *testing.T, h *harness, srv *httptest.Server, id string) *lobbyConn {
	t.Helper()
	finishMatch(t, h, id)
	fakeWrite(t, h, id, "ever_occupied", "true")
	lc, _, err := dialLobby(t, srv, id, "Newbie", "", "")
	if err != nil {
		t.Fatal(err)
	}
	lc.waitState("post-game lobby", func(ev map[string]any) bool {
		value, _ := ev["post_game"].(bool)
		return value
	})
	return lc
}

// startNextRound has the host start the next round from the post-game lobby.
func startNextRound(t *testing.T, srv *httptest.Server, lc *lobbyConn, hostToken, id string) {
	t.Helper()
	if code, _, raw := api(t, srv, "POST", "/api/rooms/"+id+"/start", hostToken, ""); code != http.StatusAccepted {
		t.Fatalf("post-game start: %d %s", code, raw)
	}
	lc.next("starting")
}

func roomExists(h *harness, id string) bool {
	h.m.mu.Lock()
	defer h.m.mu.Unlock()
	_, ok := h.m.rooms[id]
	return ok
}

func roomInPostGame(h *harness, id string) bool {
	h.m.mu.Lock()
	defer h.m.mu.Unlock()
	r := h.m.rooms[id]
	return r != nil && r.lobby != nil && r.lobby.postGame
}

// The next game started from the post-game lobby is a new process.  If nobody
// ever connects to it, the startup grace reaps the whole room.
func TestPostGameNextGameNobodyConnectsIsReaped(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.36", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	lc := openPostGameLobby(t, h, srv, resp.ID)
	startNextRound(t, srv, lc, resp.HostToken, resp.ID)
	// The new process starts with nobody connected.
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	h.m.reapOnce(time.Now())
	if !roomExists(h, resp.ID) {
		t.Fatal("the next game was reaped inside its startup grace")
	}
	endFakeSession(t, h, resp.ID, "") // the engine's own startup grace ends it, with no result
	h.m.reapOnce(time.Now())
	if roomExists(h, resp.ID) {
		t.Fatal("a next game nobody connected to kept its room past the grace")
	}
}

// A game that ends while its players are connected leaves a post-game lobby
// again, however many games the room has run.
func TestPostGameLobbyAfterSecondGame(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.37", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	lc := openPostGameLobby(t, h, srv, resp.ID)
	startNextRound(t, srv, lc, resp.HostToken, resp.ID)
	finishMatch(t, h, resp.ID)
	if !roomInPostGame(h, resp.ID) {
		t.Fatal("the second game did not end in a post-game lobby")
	}
}

// A Start that cannot spawn leaves the post-game lobby (and its members) in
// place so the host can try again.
func TestPostGameStartFailureKeepsTheLobby(t *testing.T) {
	var starts int
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	h.m.deps.Command = func(name string, args ...string) *exec.Cmd {
		starts++
		if starts > 1 {
			return fakeCommand("incompatible")(name, args...)
		}
		return fakeCommand("serve")(name, args...)
	}
	resp, err := h.m.Create(t.Context(), "198.51.100.39", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	lc := openPostGameLobby(t, h, srv, resp.ID)
	code, _, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken)
	if code != http.StatusAccepted {
		t.Fatalf("failed post-game start: %d %s", code, raw)
	}
	if !roomInPostGame(h, resp.ID) {
		t.Fatal("a failed Start dropped the post-game lobby")
	}
	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	members := 0
	if r != nil && r.lobby != nil {
		members = len(r.lobby.members)
		if r.lobby.starting {
			members = -1
		}
	}
	h.m.mu.Unlock()
	if members != 1 {
		t.Fatalf("members after a failed Start = %d, want 1 and not starting", members)
	}
	_ = lc
}

// An engine that exits without a result (a crash, or a game that never ran)
// takes its room with it.
func TestExitWithoutResultRemovesTheRoom(t *testing.T) {
	h, _ := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.40", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	endFakeSession(t, h, resp.ID, "")
	h.m.reapOnce(time.Now())
	if roomExists(h, resp.ID) {
		t.Fatal("a room whose engine left no result was kept")
	}
}

// An expired room is detached when the verdict is made: nobody can be seated
// in, or start, a room that is about to be torn down.
func TestReapedRoomIsDetachedBeforeTeardown(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4, StartupGraceSec: 1})
	resp, err := h.m.Create(t.Context(), "198.51.100.38", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	finishMatch(t, h, resp.ID)
	h.m.reapOnce(time.Now().Add(time.Minute))
	if roomExists(h, resp.ID) {
		t.Fatal("abandoned post-game lobby was not reaped")
	}
	if _, _, err := dialLobby(t, srv, resp.ID, "Late", "", ""); err == nil {
		t.Fatal("a reaped room still accepted a lobby socket")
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

// A room awaiting its first connection seats the host but sends no playing
// state until the dedicated server actually reports play.
func TestWaitingServerKeepsLobbyAttachedUntilPlaying(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.33", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	h.m.reapOnce(time.Now())
	lc, _, err := dialLobby(t, srv, resp.ID, "Ace", "", resp.HostToken)
	if err != nil {
		t.Fatalf("lobby socket while waiting for players: %v", err)
	}
	requireUnresolvedLobby(t, lc)
	fakeWrite(t, h, resp.ID, "players", "2\n")
	fakeWrite(t, h, resp.ID, "fake_state", "playing")
	h.m.reapOnce(time.Now())
	lc.waitState("playing lobby", func(ev map[string]any) bool { return ev["state"] == "playing" })
}

func requireUnresolvedLobby(t *testing.T, lc *lobbyConn) {
	t.Helper()
	// The error is ordered after any state frame queued during admission.
	lc.send(`{"type":"start"}`)
	ev := lc.waitFor("unresolved lobby Start refusal", func(ev map[string]any) bool {
		return ev["type"] != "chat_history"
	})
	if ev["type"] != "error" {
		t.Fatalf("expected a read-only refusal before any phase, got %v", ev)
	}
}

// A host returning before the first reap gets a host token for a live room and
// for a short round that already ended.
func TestProtectedHostCanReturnBeforeFirstReap(t *testing.T) {
	for _, game := range []string{"d1", "d2"} {
		for _, phase := range []string{"playing", "postgame"} {
			t.Run(game+"/"+phase, func(t *testing.T) {
				h, srv := newLobbyHarness(t, Config{D2Retail: true})
				req := lobbyRequest()
				req.Game, req.Password = game, "sesame"
				resp, _ := hostedLobby(t, h, srv, req, "Hostie")
				if status, _, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken); status != http.StatusAccepted {
					t.Fatalf("start: %d %s", status, raw)
				}
				if phase == "playing" {
					fakeWrite(t, h, resp.ID, "players", "2\n")
					fakeWrite(t, h, resp.ID, "fake_state", "playing")
				} else {
					endFakeSession(t, h, resp.ID, fakeFinal)
				}
				token := exchangeHostToken(t, srv, resp)
				lc, _, err := dialLobby(t, srv, resp.ID, "Hostie", token, resp.HostToken)
				if err != nil {
					t.Fatalf("return handshake: %v", err)
				}
				if ev := lc.next("state"); ev["state"] != phase {
					t.Fatalf("return state = %v, want %s", ev["state"], phase)
				}
			})
		}
	}
}

func exchangeHostToken(t *testing.T, srv *httptest.Server, resp Response) string {
	t.Helper()
	code, body, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/host-token", resp.HostToken, "")
	token, _ := body["token"].(string)
	if code != http.StatusOK || token == "" {
		t.Fatalf("protected host-token exchange: %d %s", code, raw)
	}
	return token
}

// The post-game scoreboard is published as silent system chat lines, sorted by
// kills (descending), deaths (ascending), then name.
func TestPostGameSummaryChatLines(t *testing.T) {
	cases := []struct {
		name   string
		title  string
		level  int
		levels int
		rows   []matchScore
		want   []string
	}{
		{"winner", "Descent: First Strike", 1, 27, []matchScore{{Name: "Bolt", Kills: 3, Deaths: 5}, {Name: "Ace", Kills: 7, Deaths: 2}, {Name: "Cy", Kills: 3, Deaths: 1}},
			[]string{"Game on Descent: First Strike level 1 complete! Winner: Ace", "- Ace | k/d 7/2", "- Cy | k/d 3/1", "- Bolt | k/d 3/5"}},
		{"winner-single-level", "Athena", 1, 1, []matchScore{{Name: "Ace", Kills: 7, Deaths: 2}},
			[]string{"Game on Athena complete! Winner: Ace", "- Ace | k/d 7/2"}},
		{"winner-level-3", "Total Anarchy", 3, 10, []matchScore{{Name: "Zed", Kills: 5, Deaths: 0}},
			[]string{"Game on Total Anarchy level 3 complete! Winner: Zed", "- Zed | k/d 5/0"}},
		{"tie", "Misery", 1, 1, []matchScore{{Name: "Zed", Slot: 7, Kills: 4, Deaths: 1}, {Name: "Amy", Slot: 8, Kills: 4, Deaths: 1}, {Name: "Low", Kills: 1, Deaths: 0}},
			[]string{"Game on Misery complete! Tie: Amy, Zed", "- Amy | k/d 4/1", "- Zed | k/d 4/1", "- Low | k/d 1/0"}},
		{"tie-level", "Total Anarchy", 2, 10, []matchScore{{Name: "Zed", Kills: 4, Deaths: 1}, {Name: "Amy", Kills: 4, Deaths: 1}},
			[]string{"Game on Total Anarchy level 2 complete! Tie: Amy, Zed", "- Amy | k/d 4/1", "- Zed | k/d 4/1"}},
		{"no-scorers", "Misery", 1, 1, []matchScore{{Name: "Zed"}, {Name: "Amy"}},
			[]string{"Game on Misery complete! No winner", "- Amy | k/d 0/0", "- Zed | k/d 0/0"}},
		{"no-scorer-single", "Misery", 1, 1, []matchScore{{Name: "Amy"}},
			[]string{"Game on Misery complete! No winner", "- Amy | k/d 0/0"}},
		{"empty", "Athena", 1, 1, nil, []string{"Game on Athena complete!"}},
		{"empty-level", "Total Anarchy", 4, 10, nil, []string{"Game on Total Anarchy level 4 complete!"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h, _ := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
			r := &room{id: "x"}
			s := &matchSummary{MissionTitle: c.title, Level: c.level, LevelCount: c.levels, Players: c.rows}
			s.Winner = winningName(c.rows)
			h.m.mu.Lock()
			h.m.publishSummaryLocked(r, s)
			hist := r.chatHistory.snapshot()
			h.m.mu.Unlock()
			if len(hist) != len(c.want) {
				t.Fatalf("history = %+v, want %v", hist, c.want)
			}
			for i, l := range hist {
				if l.Text != c.want[i] || l.Cue != "summary" || l.From != "" || l.Badge != "" {
					t.Fatalf("line %d = %+v, want %q", i, l, c.want[i])
				}
			}
			if c.name == "tie" {
				want := []chatSpan{{T: "Amy", Hl: true, Color: "ship-0"}, {T: "Zed", Hl: true, Color: "ship-7"}}
				var names []chatSpan
				for _, span := range hist[0].Spans {
					if span.Color != "" {
						names = append(names, span)
					}
				}
				if !slices.Equal(names, want) {
					t.Fatalf("tie headline name spans = %+v, want %+v", names, want)
				}
			}
		})
	}
}

func TestPostGameTeamSummary(t *testing.T) {
	cases := []struct {
		name       string
		game, mode string
		teamJSON   string
		scores     *teamScorePair
		winner     string
		outcome    string
		highlights []string
	}{
		{"fallback sums kills by normalized team", "d1", "team_anarchy", "",
			&teamScorePair{Blue: 7, Red: 8}, "Red Team", "Winner: Red Team", []string{"Red Team"}},
		{"CTF score overrides kills", "d2", "capture_flag", `,"team_scores":{"blue":2,"red":1}`,
			&teamScorePair{Blue: 2, Red: 1}, "Blue Team", "Winner: Blue Team", []string{"Blue Team"}},
		{"team tie", "d1", "team_anarchy", `,"team_scores":{"blue":4,"red":4}`,
			&teamScorePair{Blue: 4, Red: 4}, "Tie", "Tie: Blue Team, Red Team", []string{"Blue Team", "Red Team"}},
		{"zero scores override kills", "d1", "team_anarchy", `,"team_scores":{"blue":0,"red":0}`,
			&teamScorePair{}, "", "No winner", nil},
		{"negative scores", "d1", "team_anarchy", `,"team_scores":{"blue":-2,"red":-1}`,
			&teamScorePair{Blue: -2, Red: -1}, "Red Team", "Winner: Red Team", []string{"Red Team"}},
		{"individual winner", "d1", "anarchy", `,"team_scores":{"blue":0,"red":3}`,
			nil, "Ace", "Winner: Ace", []string{"Ace"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h := newHarness(t, Config{D1Retail: true, D2Retail: true}, nil)
			req := sampleRequest()
			req.Game, req.Mode = c.game, c.mode
			title, level, levelLabel := "Holesky", 1, ""
			req.Mission = "holesky1"
			if c.game == "d2" {
				req.Mission, title, level, levelLabel = "adak", "Adak", 2, " level 2"
			}
			resp, err := h.m.Create(t.Context(), lobbyIP, req)
			if err != nil {
				t.Fatal(err)
			}
			final := fmt.Sprintf(`{"reason":"finished","mission":%q,"title":%q,"level":%d,"players":[
				{"name":"Bolt","slot":1,"kills":3,"deaths":5,"team":"red"},
				{"name":"Ace","slot":8,"kills":7,"deaths":2,"team":" BLUE "},
				{"name":"Cy","kills":5,"deaths":1,"team":"Red"}]%s}`, req.Mission, title, level, c.teamJSON)
			endFakeSession(t, h, resp.ID, final)
			h.m.reapOnce(time.Now())

			h.m.mu.Lock()
			r := h.m.rooms[resp.ID]
			if r == nil || r.lobby == nil || r.lobby.summary == nil {
				h.m.mu.Unlock()
				t.Fatal("no post-game summary")
			}
			summary := r.lobby.summary
			hist := r.chatHistory.snapshot()
			h.m.mu.Unlock()

			if summary.Winner != c.winner || !reflect.DeepEqual(summary.TeamScores, c.scores) {
				t.Fatalf("summary winner and team scores = %q, %+v, want %q, %+v", summary.Winner, summary.TeamScores, c.winner, c.scores)
			}
			if rows := summary.Players; len(rows) != 3 || rows[0].Slot != 1 || rows[1].Slot != 8 || rows[2].Slot != 0 {
				t.Fatalf("scoreboard slots missing or incorrect: %+v", rows)
			}
			want := []string{"Game on " + title + levelLabel + " complete! " + c.outcome,
				"- Ace | k/d 7/2", "- Cy | k/d 5/1", "- Bolt | k/d 3/5"}
			if len(hist) != len(want) {
				t.Fatalf("history = %+v, want %v", hist, want)
			}
			for i, line := range hist {
				if line.Text != want[i] || line.Cue != "summary" {
					t.Fatalf("line %d = %+v, want %q", i, line, want[i])
				}
			}
			colors := map[string]string{"Blue Team": "team-blue", "Red Team": "team-red",
				"Ace": "team-blue", "Cy": "team-red", "Bolt": "team-red"}
			if c.mode == "anarchy" {
				colors = map[string]string{"Ace": "ship-0", "Bolt": "ship-1"}
			}
			for _, line := range hist {
				for _, span := range line.Spans {
					if span.Color != colors[span.T] || span.Color != "" && !span.Hl {
						t.Errorf("span = %+v, want color %q on highlighted names", span, colors[span.T])
					}
				}
			}
			for i, name := range []string{"Ace", "Cy", "Bolt"} {
				wantName := chatSpan{T: name, Hl: true, Color: colors[name]}
				spans := hist[i+1].Spans
				if len(spans) != 3 || spans[1] != wantName {
					t.Errorf("row spans = %+v, want name span %+v", spans, wantName)
				}
			}
			var highlighted []string
			var headline strings.Builder
			for _, span := range hist[0].Spans {
				headline.WriteString(span.T)
				if span.Hl {
					highlighted = append(highlighted, span.T)
				}
			}
			if wantHighlights := append([]string{title}, c.highlights...); headline.String() != want[0] || !slices.Equal(highlighted, wantHighlights) {
				t.Fatalf("headline spans = %+v, want %q highlighting %v", hist[0].Spans, want[0], wantHighlights)
			}
		})
	}
}
