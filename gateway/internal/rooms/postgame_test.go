package rooms

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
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
	// The engine may report playing with zero players for one status sample.
	// Keep the room and socket until it reports that the match ended.
	fakeWrite(t, h, resp.ID, "players", "0\n")
	h.m.reapOnce(time.Now())
	if !roomExists(h, resp.ID) || roomInPostGame(h, resp.ID) {
		t.Fatal("a transient empty playing status ended the room or match")
	}
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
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
	if code, _, raw := api(t, srv, "POST", "/api/rooms/"+id+"/start", hostToken, ""); code != 200 {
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

// requireEndsAfterGrace checks a next round that nobody joined: once its
// startup grace has run out it leaves play (the post-game lobby opens for the
// round that ran and went empty) and the post-game grace then reaps the room.
func requireEndsAfterGrace(t *testing.T, h *harness, id string) {
	t.Helper()
	h.m.reapOnce(time.Now().Add(time.Minute))
	if !roomInPostGame(h, id) {
		t.Fatal("next round nobody joined did not leave play once its grace ran out")
	}
	h.m.reapOnce(time.Now().Add(3 * time.Minute))
	if roomExists(h, id) {
		t.Fatal("next-round room nobody connected to was kept past the grace")
	}
}

// Right after a post-game Start the server still counts the previous round's
// slots.  They must not end the next round's startup grace: once they leave
// before any lobby member has connected, the room is still inside its grace.
func TestPostGameNextRoundIgnoresPreviousRoundSlots(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4, StartupGraceSec: 30})
	resp, err := h.m.Create(t.Context(), "198.51.100.35", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	lc := openPostGameLobby(t, h, srv, resp.ID)
	startNextRound(t, srv, lc, resp.HostToken, resp.ID)
	// Still the previous round's intermission with a slot that has not gone.
	fakeWrite(t, h, resp.ID, "players", "1\n")
	fakeWrite(t, h, resp.ID, "fake_state", "intermission")
	h.m.reapOnce(time.Now())
	// The engine resets the level and still counts that slot while waiting.
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	h.m.reapOnce(time.Now())
	// The slot leaves before any lobby member has connected.
	fakeWrite(t, h, resp.ID, "players", "0\n")
	h.m.reapOnce(time.Now())
	if !roomExists(h, resp.ID) {
		t.Fatal("previous round's slots ended the next round's startup grace")
	}
	if roomInPostGame(h, resp.ID) {
		t.Fatal("previous round's slots re-opened a post-game lobby inside the grace")
	}
	requireEndsAfterGrace(t, h, resp.ID)
}

// The members connect to the new round: it is then judged like any round, and
// ends in the post-game lobby when they leave.
func TestPostGameNextRoundNotReapedWhileMembersConnect(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4, StartupGraceSec: 30})
	resp, err := h.m.Create(t.Context(), "198.51.100.33", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	lc := openPostGameLobby(t, h, srv, resp.ID)
	startNextRound(t, srv, lc, resp.HostToken, resp.ID)
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	h.m.reapOnce(time.Now())
	if !roomExists(h, resp.ID) {
		t.Fatal("next-round room was reaped before its members connected")
	}
	fakeWrite(t, h, resp.ID, "players", "1\n")
	fakeWrite(t, h, resp.ID, "fake_state", "playing")
	h.m.reapOnce(time.Now())
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "intermission")
	h.m.reapOnce(time.Now())
	if !roomInPostGame(h, resp.ID) {
		t.Fatal("next round that was played and emptied did not open a post-game lobby")
	}
}

// A next round nobody connects to is not kept forever.
func TestPostGameNextRoundNobodyConnects(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4, StartupGraceSec: 30})
	resp, err := h.m.Create(t.Context(), "198.51.100.34", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	lc := openPostGameLobby(t, h, srv, resp.ID)
	startNextRound(t, srv, lc, resp.HostToken, resp.ID)
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	h.m.reapOnce(time.Now())
	if !roomExists(h, resp.ID) || roomInPostGame(h, resp.ID) {
		t.Fatal("next-round room did not stay in startup inside its grace")
	}
	requireEndsAfterGrace(t, h, resp.ID)
}

// A member joins the next round and leaves again between two reap polls, so no
// poll ever sees a player.  The engine's ever_occupied latch is still set from
// round one, so only its per-round latch tells this from a round nobody joined:
// the quick abort opens the post-game lobby at once instead of leaving the room
// in startup limbo until the grace runs out.
func TestPostGameNextRoundQuickAbortOpensPostGame(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4, StartupGraceSec: 30})
	resp, err := h.m.Create(t.Context(), "198.51.100.39", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	lc := openPostGameLobby(t, h, srv, resp.ID)
	startNextRound(t, srv, lc, resp.HostToken, resp.ID)
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	h.m.reapOnce(time.Now())
	if !roomExists(h, resp.ID) || roomInPostGame(h, resp.ID) {
		t.Fatal("next-round room did not stay in startup inside its grace")
	}
	// A player connected and left before the next poll.
	fakeWrite(t, h, resp.ID, "round_occupied", "true")
	h.m.reapOnce(time.Now())
	if !roomExists(h, resp.ID) {
		t.Fatal("next-round quick abort was reaped")
	}
	if !roomInPostGame(h, resp.ID) {
		t.Fatal("next-round quick abort did not open the post-game lobby")
	}
}

// The engine can report "playing" with nobody left for a moment after the last
// player of the next round quits.  The per-round latch says somebody connected,
// so that sample neither reaps the room nor opens the lobby early; the lobby
// opens once the engine publishes its next state.
func TestPostGameNextRoundQuickAbortSurvivesEmptyPlaying(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4, StartupGraceSec: 1})
	resp, err := h.m.Create(t.Context(), "198.51.100.41", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	lc := openPostGameLobby(t, h, srv, resp.ID)
	startNextRound(t, srv, lc, resp.HostToken, resp.ID)
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "playing")
	fakeWrite(t, h, resp.ID, "round_occupied", "true")
	h.m.reapOnce(time.Now())
	if !roomExists(h, resp.ID) {
		t.Fatal("empty playing status after a next-round quick abort reaped the room")
	}
	// Even past the startup grace the transient sample does not reap it.
	h.m.reapOnce(time.Now().Add(time.Minute))
	if !roomExists(h, resp.ID) {
		t.Fatal("empty playing status past the grace reaped the room")
	}
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	h.m.reapOnce(time.Now().Add(time.Minute))
	if !roomExists(h, resp.ID) || !roomInPostGame(h, resp.ID) {
		t.Fatal("post-game lobby did not open once the engine left playing")
	}
}

// The per-round latch is cleared when the next round starts: the previous
// round's latch, still reported until the engine resets, opens nothing early.
func TestPostGameNextRoundStaleRoundLatchIgnored(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4, StartupGraceSec: 30})
	resp, err := h.m.Create(t.Context(), "198.51.100.40", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	id := resp.ID
	lc := openPostGameLobby(t, h, srv, id)
	startNextRound(t, srv, lc, resp.HostToken, id)
	fakeWrite(t, h, id, "players", "0\n")
	fakeWrite(t, h, id, "round_occupied", "true")
	fakeWrite(t, h, id, "fake_state", "intermission")
	h.m.reapOnce(time.Now())
	h.m.mu.Lock()
	starting := h.m.rooms[id] != nil && h.m.rooms[id].roundStarting
	h.m.mu.Unlock()
	if !starting {
		t.Fatal("the previous round's latch ended startup grace")
	}
	fakeWrite(t, h, id, "round_occupied", "false")
	fakeWrite(t, h, id, "fake_state", "waiting_for_players")
	h.m.reapOnce(time.Now())
	if !roomExists(h, id) || roomInPostGame(h, id) {
		t.Fatal("a round nobody joined was judged by the previous round's latch")
	}
	requireEndsAfterGrace(t, h, id)
}

func TestPostGameNextRoundFirstOccupiedSampleIsIntermission(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4, StartupGraceSec: 30})
	resp, err := h.m.Create(t.Context(), "198.51.100.42", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	id := resp.ID
	lc := openPostGameLobby(t, h, srv, id)
	startNextRound(t, srv, lc, resp.HostToken, id)
	fakeWrite(t, h, id, "players", "0\n")
	fakeWrite(t, h, id, "fake_state", "waiting_for_players")
	fakeWrite(t, h, id, "round_occupied", "false")

	lc, _, err = dialLobby(t, srv, id, "Ace", "", resp.HostToken)
	if err != nil {
		t.Fatal(err)
	}
	requireUnresolvedLobby(t, lc)
	// The next poll misses play entirely, and map rotation will clear the latch again.
	fakeWrite(t, h, id, "fake_state", "intermission")
	fakeWrite(t, h, id, "round_occupied", "true")
	h.m.reapOnce(time.Now())
	requirePostGame(t, h, id)
	lc.waitState("post-game lobby", func(ev map[string]any) bool { return ev["state"] == "postgame" })
}

// A reap poll that sampled the previous round before the host's Start must not
// apply that sample to the next round once it finally completes.
func TestPostGameNextRoundDiscardsInFlightPreviousRoundPoll(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4, StartupGraceSec: 30})
	resp, err := h.m.Create(t.Context(), "198.51.100.36", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	id := resp.ID
	lc := openPostGameLobby(t, h, srv, id)
	// The poll samples the previous round as live with players, then is held
	// before it can deliver the answer.
	fakeWrite(t, h, id, "players", "2\n")
	fakeWrite(t, h, id, "fake_state", "playing")
	fakeWrite(t, h, id, "stall_status", "")
	polled := make(chan struct{})
	go func() {
		defer close(polled)
		h.m.reapOnce(time.Now())
	}()
	time.Sleep(300 * time.Millisecond)
	// Meanwhile the host starts the next round and the old players leave.
	startNextRound(t, srv, lc, resp.HostToken, id)
	fakeWrite(t, h, id, "players", "0\n")
	fakeWrite(t, h, id, "fake_state", "waiting_for_players")
	if err := os.Remove(filepath.Join(h.work, id, "stall_status")); err != nil {
		t.Fatal(err)
	}
	<-polled
	// Nobody joins the new round: it is still in startup, not a re-opened
	// post-game lobby.
	h.m.reapOnce(time.Now())
	if !roomExists(h, id) {
		t.Fatal("next-round room was reaped inside its grace")
	}
	if roomInPostGame(h, id) {
		t.Fatal("the previous round's in-flight poll re-opened a post-game lobby")
	}
	requireEndsAfterGrace(t, h, id)
}

// A poll that is deciding about the empty post-game lobby while a member joins
// and the host starts the next round must not delete the restarted room.
func TestPostGameStaleExpiryCannotUndoStart(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4, StartupGraceSec: 30})
	resp, err := h.m.Create(t.Context(), "198.51.100.37", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	id := resp.ID
	finishMatch(t, h, id)
	fakeWrite(t, h, id, "ever_occupied", "true")
	fakeWrite(t, h, id, "players", "0\n")
	fakeWrite(t, h, id, "stall_status", "")
	polled := make(chan struct{})
	go func() {
		defer close(polled)
		// Far enough ahead that the empty post-game lobby counts as expired.
		h.m.reapOnce(time.Now().Add(time.Minute))
	}()
	time.Sleep(300 * time.Millisecond)
	lc, _, err := dialLobby(t, srv, id, "Newbie", "", "")
	if err != nil {
		t.Fatal(err)
	}
	lc.waitState("post-game lobby", func(ev map[string]any) bool {
		value, _ := ev["post_game"].(bool)
		return value
	})
	startNextRound(t, srv, lc, resp.HostToken, id)
	if err := os.Remove(filepath.Join(h.work, id, "stall_status")); err != nil {
		t.Fatal(err)
	}
	<-polled
	if !roomExists(h, id) {
		t.Fatal("a stale expiry decision deleted the room after a successful Start")
	}
	requireEndsAfterGrace(t, h, id)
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
	select {
	case ev := <-lc.events:
		if ev["type"] != "error" {
			t.Fatalf("expected a read-only refusal before any phase, got %v", ev)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("unresolved lobby did not reject Start")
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
				if status, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); status != 200 {
					t.Fatalf("start: %d %s", status, raw)
				}
				fakeWrite(t, h, resp.ID, "round_occupied", "true")
				if phase == "playing" {
					fakeWrite(t, h, resp.ID, "players", "2\n")
					fakeWrite(t, h, resp.ID, "fake_state", "playing")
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
	fakeWrite(t, h, resp.ID, "round_occupied", "true")
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	lc, _, err := dialLobby(t, srv, resp.ID, "Hostie", "", resp.HostToken)
	if err != nil {
		t.Fatalf("returning host's handshake after a short later round: %v", err)
	}
	lc.waitState("post-game lobby", func(ev map[string]any) bool { return ev["state"] == "postgame" })
	requirePostGame(t, h, resp.ID)
}
