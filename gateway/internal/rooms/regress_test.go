package rooms

import (
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// A protected room keeps its password through the engine's exit, the post-game
// lobby and the next Start.
func TestPostGameKeepsTheRoomPassword(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	req := lobbyRequest()
	req.Password = "sesame"
	resp, host := hostedLobby(t, h, srv, req, "Hostie")
	if code, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); code != 200 {
		t.Fatalf("start: %d %s", code, raw)
	}
	host.next("starting")
	endFakeSession(t, h, resp.ID, fakeFinal)
	h.m.reapOnce(time.Now())
	if !roomInPostGame(h, resp.ID) {
		t.Fatal("the room did not reach its post-game lobby")
	}
	if !h.auth.Required(resp.ID) {
		t.Fatal("the room lost its password when its engine exited")
	}
	if _, _, err := dialLobby(t, srv, resp.ID, "Guest", "", ""); err == nil {
		t.Fatal("a guest without a token entered a protected post-game lobby")
	}
	tok, err := h.auth.Issue(resp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := dialLobby(t, srv, resp.ID, "Guest", tok, ""); err != nil {
		t.Fatalf("a guest with a valid token was refused: %v", err)
	}
}

// The room stays listed, and its lookups keep answering, across the engine's
// exit and across the next Start.
func TestRoomStaysListedAcrossHandoffs(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.50", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	lc := openPostGameLobby(t, h, srv, resp.ID)
	s, ok := h.reg.Get(resp.ID)
	if !ok || s.State != "postgame" {
		t.Fatalf("post-game listing = %+v, %v", s, ok)
	}
	for _, sv := range h.m.Servers() {
		if sv.ID == resp.ID {
			t.Fatalf("Web Admin lists a server-less lobby: %+v", sv)
		}
	}
	startNextRound(t, srv, lc, resp.HostToken, resp.ID)
	if _, ok := h.reg.Get(resp.ID); !ok {
		t.Fatal("the room was not listed once its next engine registered")
	}
	found := false
	for _, sv := range h.m.Servers() {
		found = found || sv.ID == resp.ID && sv.RPC != ""
	}
	if !found {
		t.Fatal("the next engine is not offered to Web Admin")
	}
}

// A returning host's handshake waits for the exit to resolve instead of being
// refused while another check holds the room.
func TestReturningHostWaitsForExitResolution(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, _ := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	if code, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); code != 200 {
		t.Fatalf("start: %d %s", code, raw)
	}
	endFakeSession(t, h, resp.ID, fakeFinal)
	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	h.m.mu.Unlock()
	r.reapMu.Lock() // a reap of this room is in flight
	type result struct {
		lc  *lobbyConn
		err error
	}
	done := make(chan result, 1)
	go func() {
		lc, _, err := dialLobby(t, srv, resp.ID, "Hostie", "", resp.HostToken)
		done <- result{lc, err}
	}()
	select {
	case <-done:
		t.Fatal("the handshake did not wait for the room's exit to be resolved")
	case <-time.After(200 * time.Millisecond):
	}
	h.m.endSession(time.Now(), r)
	r.reapMu.Unlock()
	res := <-done
	if res.err != nil {
		t.Fatalf("returning host refused: %v", res.err)
	}
	if ev := res.lc.next("state"); ev["state"] != "postgame" {
		t.Fatalf("returning host landed in %v, want postgame", ev["state"])
	}
}

// A status sample taken before the engine ended must not delete the finished
// match when it finally arrives.
func TestStaleWaitingSampleCannotDeleteFinishedMatch(t *testing.T) {
	h, _ := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.51", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	h.m.afterStatus = func(*room) {
		h.m.afterStatus = nil
		endFakeSession(t, h, resp.ID, fakeFinal)
	}
	h.m.reapOnce(time.Now().Add(time.Hour))
	if !roomInPostGame(h, resp.ID) {
		t.Fatal("a stale waiting sample removed a match that had finished")
	}
}

// Results that are not a usable result open no post-game lobby.
func TestUnusableResultRemovesTheRoom(t *testing.T) {
	for _, final := range []string{"{}", "null", "[]", `{"reason":""}`, `{"reason":"x"}`, "not json"} {
		h, _ := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
		resp, err := h.m.Create(t.Context(), "198.51.100.52", sampleRequest())
		if err != nil {
			t.Fatal(err)
		}
		endFakeSession(t, h, resp.ID, final)
		h.m.reapOnce(time.Now())
		if roomExists(h, resp.ID) {
			t.Fatalf("result %q opened a post-game lobby", final)
		}
	}
}

// A previous result that cannot be cleared fails the Start rather than being
// mistaken for the new match's.
func TestStartRefusedWhenOldResultCannotBeCleared(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.53", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	openPostGameLobby(t, h, srv, resp.ID)
	final := filepath.Join(h.work, resp.ID, "state", "final.json")
	if err := os.Remove(final); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(final, "stuck"), 0o700); err != nil { // a directory cannot be removed while it has contents
		t.Fatal(err)
	}
	code, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, "")
	if code == http.StatusOK {
		t.Fatalf("Start went ahead over an uncleared result: %s", raw)
	}
	if !roomInPostGame(h, resp.ID) {
		t.Fatal("a refused Start dropped the post-game lobby")
	}
}

// The next match admits only the pilots in the lobby that starts it.
func TestPostGameStartRebuildsAdmissionRosters(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.54", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	lc := openPostGameLobby(t, h, srv, resp.ID)
	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	r.joinRoster = append(r.joinRoster, 0xdeadbeef)
	r.roster["s:gone-guest"] = time.Now()
	h.m.mu.Unlock()
	startNextRound(t, srv, lc, resp.HostToken, resp.ID)
	h.m.mu.Lock()
	defer h.m.mu.Unlock()
	for _, id := range r.joinRoster {
		if id == 0xdeadbeef {
			t.Fatal("an absent guest of an earlier match is still in the join roster")
		}
	}
	if _, ok := r.roster["s:gone-guest"]; ok {
		t.Fatal("an absent guest of an earlier match is still admitted")
	}
}

// Startup expiry holds only while the engine is still waiting for its first
// player: a join and match start between the sample and the verdict save it.
func TestExpiryRevalidatesTheEngineState(t *testing.T) {
	h, _ := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.60", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	h.m.afterStatus = func(*room) {
		h.m.afterStatus = nil
		fakeWrite(t, h, resp.ID, "players", "1\n")
		fakeWrite(t, h, resp.ID, "fake_state", "playing")
	}
	h.m.reapOnce(time.Now().Add(time.Hour))
	if !roomExists(h, resp.ID) {
		t.Fatal("a stale waiting sample killed a match that had started")
	}
}

// A clean exit during the handshake's own status call, which fails as the
// engine goes away, still lands the returning host in the post-game lobby.
func TestReturningHostSurvivesExitDuringStatusCall(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, _ := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	if code, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); code != 200 {
		t.Fatalf("start: %d %s", code, raw)
	}
	fakeWrite(t, h, resp.ID, "stall_status", "")
	type result struct {
		lc  *lobbyConn
		err error
	}
	done := make(chan result, 1)
	go func() {
		lc, _, err := dialLobby(t, srv, resp.ID, "Hostie", "", resp.HostToken)
		done <- result{lc, err}
	}()
	time.Sleep(300 * time.Millisecond)
	endFakeSession(t, h, resp.ID, fakeFinal)
	res := <-done
	if res.err != nil {
		t.Fatalf("returning host refused: %v", res.err)
	}
	if ev := res.lc.next("state"); ev["state"] != "postgame" {
		t.Fatalf("returning host landed in %v, want postgame", ev["state"])
	}
}

// A replacement engine that dies before it is published is not acknowledged.
func TestPostGameStartRefusesAnEngineThatAlreadyDied(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.61", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	openPostGameLobby(t, h, srv, resp.ID)
	h.m.beforePublish = func(*room) {
		h.m.beforePublish = nil
		endFakeSession(t, h, resp.ID, "")
	}
	code, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, "")
	if code == http.StatusOK {
		t.Fatalf("Start acknowledged a dead engine: %s", raw)
	}
	if !roomInPostGame(h, resp.ID) {
		t.Fatal("the post-game lobby was dropped")
	}
	if s, ok := h.reg.Get(resp.ID); !ok || s.State != "postgame" {
		t.Fatalf("listing after a dead start = %+v, %v", s, ok)
	}
	for _, sv := range h.m.Servers() {
		if sv.ID == resp.ID {
			t.Fatalf("dead engine listed: %+v", sv)
		}
	}
}

// A nonzero exit is not a finished match, whatever file it left.
func TestNonzeroExitWithValidResultRemovesTheRoom(t *testing.T) {
	h, _ := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.62", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	fakeWrite(t, h, resp.ID, "exit_fail", "")
	endFakeSession(t, h, resp.ID, fakeFinal)
	h.m.reapOnce(time.Now())
	if roomExists(h, resp.ID) {
		t.Fatal("a crashed engine opened a post-game lobby")
	}
}

// An exited engine is not offered to Web Admin before its room is resolved.
func TestServersSkipsAnExitedEngine(t *testing.T) {
	h, _ := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.63", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	endFakeSession(t, h, resp.ID, fakeFinal)
	for _, sv := range h.m.Servers() {
		if sv.ID == resp.ID {
			t.Fatalf("exited engine listed: %+v", sv)
		}
	}
}

// A status sample never removes a room, however old the room is: the engine
// decides a startup expiry itself, serialized with admitting its first pilot,
// and its exit is what the gateway acts on.  A pilot who joins after the last
// sample therefore cannot lose the match to the gateway.
func TestExpiryWaitsForTheEnginesOwnGrace(t *testing.T) {
	h, _ := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.62", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	h.m.afterStatus = func(*room) {
		h.m.afterStatus = nil
		fakeWrite(t, h, resp.ID, "players", "1\n")
		fakeWrite(t, h, resp.ID, "fake_state", "playing")
	}
	h.m.reapOnce(time.Now().Add(time.Hour))
	h.m.reapOnce(time.Now().Add(2 * time.Hour))
	if !roomExists(h, resp.ID) {
		t.Fatal("the gateway removed a room on a status sample")
	}
}

// A pilot is never seated in the read-only lobby of an engine whose exit is
// already recorded, even when the status call fails and nothing reaps the room.
func TestHandshakeNeverSeatsAnExitedEngine(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, _ := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	if code, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); code != 200 {
		t.Fatalf("start: %d %s", code, raw)
	}
	endFakeSession(t, h, resp.ID, fakeFinal)
	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	h.m.mu.Unlock()
	<-r.exited
	lc, _, err := dialLobby(t, srv, resp.ID, "Hostie", "", resp.HostToken)
	if err != nil {
		t.Fatalf("returning host refused: %v", err)
	}
	if ev := lc.next("state"); ev["state"] != "postgame" {
		t.Fatalf("first state %v, want postgame", ev["state"])
	}
}

// An engine that dies after it was published but before Start commits is not
// acknowledged, and the post-game lobby survives.
func TestPostGameStartRefusesAnEngineThatDiedAfterPublication(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.64", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	openPostGameLobby(t, h, srv, resp.ID)
	h.m.beforeCommit = func(*room) {
		h.m.beforeCommit = nil
		endFakeSession(t, h, resp.ID, "")
	}
	code, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, "")
	if code == http.StatusOK {
		t.Fatalf("Start acknowledged a dead engine: %s", raw)
	}
	if !roomInPostGame(h, resp.ID) {
		t.Fatal("the post-game lobby was dropped")
	}
	if s, ok := h.reg.Get(resp.ID); !ok || s.State != "postgame" {
		t.Fatalf("listing after a dead start = %+v, %v", s, ok)
	}
}

// A replacement engine is not announced to the server browser until Start has
// committed it: while Start is still deciding, the post-game listing stands, so a
// process that dies in that window is never listed as playing.
func TestReplacementIsNotListedUntilStartCommits(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.65", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	openPostGameLobby(t, h, srv, resp.ID)
	var during string
	h.m.beforeCommit = func(*room) {
		h.m.beforeCommit = nil
		if s, ok := h.reg.Get(resp.ID); ok {
			during = s.State
		}
		endFakeSession(t, h, resp.ID, "")
	}
	code, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, "")
	if code == http.StatusOK {
		t.Fatalf("Start acknowledged a dead engine: %s", raw)
	}
	if during != "postgame" {
		t.Fatalf("listing while Start was deciding = %q, want the post-game lobby", during)
	}
	if s, ok := h.reg.Get(resp.ID); !ok || s.State != "postgame" {
		t.Fatalf("listing after the refused start = %+v, %v", s, ok)
	}
}

func TestStartRollsBackWhenTheEngineExitsAtPublication(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4})
	resp, err := h.m.Create(t.Context(), "198.51.100.66", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	openPostGameLobby(t, h, srv, resp.ID)
	h.m.afterUnlist = func(r *room) {
		h.m.afterUnlist = nil
		fakeWrite(t, h, resp.ID, "exit_now", "")
		select {
		case <-r.exited:
		case <-time.After(5 * time.Second):
			t.Error("the fake engine did not exit")
		}
	}
	code, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, "")
	if code == http.StatusOK {
		t.Fatalf("Start acknowledged an engine that exited at publication: %s", raw)
	}
	if s, ok := h.reg.Get(resp.ID); !ok || s.State != "postgame" {
		t.Fatalf("listing after the refused start = %+v, %v", s, ok)
	}
}
