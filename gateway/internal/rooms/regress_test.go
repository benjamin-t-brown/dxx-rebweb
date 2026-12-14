package rooms

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestLiveChatBridgeAcrossProcesses(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{})
	now := time.UnixMilli(1796832000123)
	h.m.deps.Now = func() time.Time { return now }
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	line := func(from, text, badge string) chatLine {
		return chatLine{TS: now.UnixMilli(), From: from, Text: text, Badge: badge}
	}
	lobbyChat := func(lc *lobbyConn, wireText, cleanText, from string) chatLine {
		lc.send(fmt.Sprintf(`{"type":"chat","text":%q}`, wireText))
		want := line(from, cleanText, "")
		if got := readChatEvent(t, lc.next("chat")); !reflect.DeepEqual(got, want) {
			t.Fatalf("lobby chat = %+v, want %+v", got, want)
		}
		return want
	}
	joined := func(name string) chatLine {
		return chatLine{TS: now.UnixMilli(), Text: name + " joined the lobby.", Cue: presenceCue}
	}
	history := []chatLine{joined("Hostie"), lobbyChat(host, "staging", "staging", "Hostie")}
	hudFile := filepath.Join(h.work, resp.ID, "lobby_say.json")
	checkHUD := func(want string) {
		t.Helper()
		b, err := os.ReadFile(hudFile)
		if err != nil || string(b) != want {
			t.Fatalf("HUD forwards = %q, want %q (%v)", b, want, err)
		}
	}
	// The start countdown's lines are system chat, kept in the history.
	addCountdown := func() {
		history = append(history, line("", "Game is starting...", ""))
		for i, text := range countdownLines {
			cue := "countdown"
			if i == len(countdownLines)-1 {
				cue = "go"
			}
			history = append(history, chatLine{TS: now.UnixMilli(), Text: text, Cue: cue})
		}
	}
	startNextRound(t, srv, host, resp.HostToken, resp.ID)
	addCountdown()
	fakeWrite(t, h, resp.ID, "fake_state", "playing")
	if _, err := os.Stat(hudFile); !os.IsNotExist(err) {
		t.Fatalf("staging chat forwarded to the engine: %v", err)
	}
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	requireChatHistory(t, guest, history)
	history = append(history, lobbyChat(guest, "  from lobby  ", "from lobby", "Guest"))
	waitUntilFile(t, hudFile)

	// The fake forwards HUD notices separately, as the engine does. Read through
	// two pilot samples so an echo or a replay of the first sample is observable.
	fakeWrite(t, h, resp.ID, "chat.json", `{"seq":30,"messages":[{"seq":30,"from":" Bolt\u0007 ","text":" in\u0007 game "}]}`)
	history = append(history, line("Bolt", "in game", "Game"))
	if got := readChatEvent(t, guest.next("chat")); !reflect.DeepEqual(got, history[len(history)-1]) {
		t.Fatalf("bridged pilot line = %+v", got)
	}
	fakeWrite(t, h, resp.ID, "chat.json", `{"seq":31,"messages":[{"seq":30,"from":"Bolt","text":"in game"},{"seq":31,"from":"Bolt","text":"last pilot line"}]}`)
	history = append(history, line("Bolt", "last pilot line", "Game"))
	if got := readChatEvent(t, guest.next("chat")); !reflect.DeepEqual(got, history[len(history)-1]) {
		t.Fatalf("second pilot line = %+v", got)
	}
	const firstHUD = "{\"callsign\":\"Guest\",\"text\":\"from lobby\"}\n"
	checkHUD(firstHUD)
	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	firstBridge := r.engineChat
	h.m.mu.Unlock()
	endFakeSession(t, h, resp.ID, fakeFinal)
	if firstBridge == nil || firstBridge.ctx.Err() == nil {
		t.Fatal("process exit did not cancel the chat poller")
	}
	h.m.reapOnce(now)
	guest.waitState("post-game", func(ev map[string]any) bool { return ev["post_game"] == true })
	shipColors := map[string]string{"Ace": "ship-1", "Bolt": "ship-2"}
	for _, text := range []string{"Game on Built-in Campaign level 1 complete! Winner: Ace", "- Ace | k/d 7/2", "- Bolt | k/d 3/5"} {
		line := chatLine{TS: now.UnixMilli(), Text: text, Cue: "summary"}
		if strings.HasPrefix(text, "Game on ") {
			line.Spans = []chatSpan{{T: "Game on "}, {T: "Built-in Campaign", Hl: true}, {T: " level 1 complete! Winner: "}, {T: "Ace", Hl: true, Color: shipColors["Ace"]}}
		}
		if rest, ok := strings.CutPrefix(text, "- "); ok {
			name, tail, _ := strings.Cut(rest, " |")
			line.Spans = []chatSpan{{T: "- "}, {T: name, Hl: true, Color: shipColors[name]}, {T: " |" + tail}}
		}
		history = append(history, line)
	}
	history = append(history, lobbyChat(guest, "between matches", "between matches", "Guest"))
	checkHUD(firstHUD)
	returning, _, err := dialLobby(t, srv, resp.ID, "Returner", "", "")
	if err != nil {
		t.Fatal(err)
	}
	history = append(history, joined("Returner"))
	requireChatHistory(t, returning, history)

	// The next process starts at sequence one. Its early chat is retained even
	// before a lobby socket connects for the new match.
	fakeWrite(t, h, resp.ID, "chat.json", `{"seq":1,"messages":[{"seq":1,"from":"Bolt","text":"new process"}]}`)
	startNextRound(t, srv, returning, resp.HostToken, resp.ID)
	addCountdown()
	waitUntil(t, "new process chat to reach the room history", func() bool {
		h.m.mu.Lock()
		defer h.m.mu.Unlock()
		return len(r.chatHistory.lines) > len(history)
	})
	history = append(history, line("Bolt", "new process", "Game"))
	newGuest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	requireChatHistory(t, newGuest, history) // the live lobby posts no join line
	lobbyChat(newGuest, "round two", "round two", "Guest")
	const secondHUD = firstHUD + "{\"callsign\":\"Guest\",\"text\":\"round two\"}\n"
	waitUntil(t, "second process HUD forward", func() bool {
		b, _ := os.ReadFile(hudFile)
		return strings.Contains(string(b), "round two")
	})
	checkHUD(secondHUD)

	h.m.mu.Lock()
	secondBridge := r.engineChat
	h.m.mu.Unlock()
	h.m.remove(r)
	newGuest.waitClosed()
	if secondBridge.ctx.Err() == nil || len(r.chatHistory.lines) != 0 {
		t.Fatal("room removal kept its chat poller or history")
	}
	if _, res, err := dialLobby(t, srv, resp.ID, "Guest", "", ""); err == nil || res == nil || res.StatusCode != http.StatusNotFound {
		t.Fatalf("removed lobby remained accessible: %v %v", res, err)
	}
}

func TestLobbyChatHistoryBoundAndAdmission(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{})
	var millis atomic.Int64
	millis.Store(1796832000123)
	h.m.deps.Now = func() time.Time { return time.UnixMilli(millis.Load()) }
	req := lobbyRequest()
	req.Password = "sesame"
	resp, host := hostedLobby(t, h, srv, req, "Hostie")
	const keep = 200
	const discard = 7
	want := make([]chatLine, 0, keep)
	for i := range keep + discard {
		ts := millis.Add(chatWindow.Milliseconds() + 1)
		text := fmt.Sprintf("private line %03d", i)
		host.send(fmt.Sprintf(`{"type":"chat","text":%q}`, text))
		host.next("chat")
		if i >= discard {
			want = append(want, chatLine{TS: ts, From: "Hostie", Text: text})
		}
	}
	if _, res, err := dialLobby(t, srv, resp.ID, "Guest", "", ""); err == nil || res == nil || res.StatusCode != http.StatusForbidden {
		t.Fatalf("protected history accessible without a token: %v %v", res, err)
	}
	if code, _, raw := api(t, srv, "GET", "/api/servers", "", ""); code != 200 || strings.Contains(raw, "private line") {
		t.Fatalf("server listing leaked chat: %d %s", code, raw)
	}
	tok, err := h.auth.Issue(resp.ID)
	if err != nil {
		t.Fatal(err)
	}
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", tok, "")
	if err != nil {
		t.Fatal(err)
	}
	guest.send(`{"type":"chat","text":"after seating"}`)
	want = append(want[1:], chatLine{TS: millis.Load(), Text: "Guest joined the lobby.", Cue: presenceCue})
	requireChatHistory(t, guest, want)
	if got := readChatEvent(t, guest.next("chat")); !reflect.DeepEqual(got, chatLine{TS: millis.Load(), From: "Guest", Text: "after seating"}) {
		t.Fatalf("unexpected first live line: %+v", got)
	}
}

func requireChatHistory(t *testing.T, lc *lobbyConn, want []chatLine) {
	t.Helper()
	ev := lc.waitFor("chat history before live chat", func(ev map[string]any) bool {
		return ev["type"] == "chat_history" || ev["type"] == "chat"
	})
	if ev["type"] != "chat_history" {
		t.Fatalf("live chat preceded the history snapshot: %v", ev)
	}
	raw, err := json.Marshal(ev["messages"])
	if err != nil {
		t.Fatal(err)
	}
	var got []chatLine
	if err := json.Unmarshal(raw, &got); err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("chat history mismatch (got %d lines, want %d): %v\ngot: %+v\nwant: %+v", len(got), len(want), err, got, want)
	}
}

func readChatEvent(t *testing.T, ev map[string]any) chatLine {
	t.Helper()
	ts, tsOK := ev["ts"].(float64)
	from, fromOK := ev["from"].(string)
	text, textOK := ev["text"].(string)
	badge, badgeOK := ev["badge"].(string)
	if !tsOK || !fromOK || !textOK || !badgeOK {
		t.Fatalf("incomplete chat event: %v", ev)
	}
	return chatLine{TS: int64(ts), From: from, Text: text, Badge: badge}
}

// A protected room keeps its password through the engine's exit, the post-game
// lobby and the next Start.
func TestPostGameKeepsTheRoomPassword(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	req := lobbyRequest()
	req.Password = "sesame"
	resp, host := hostedLobby(t, h, srv, req, "Hostie")
	if code, _, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken); code != http.StatusAccepted {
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
	if code, _, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken); code != http.StatusAccepted {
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
	code, _, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken)
	if code != http.StatusAccepted {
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
	if code, _, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken); code != http.StatusAccepted {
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
	code, _, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken)
	if code != http.StatusAccepted {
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
	if code, _, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken); code != http.StatusAccepted {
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
	code, _, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken)
	if code != http.StatusAccepted {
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
	code, _, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken)
	if code != http.StatusAccepted {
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
	code, _, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken)
	if code != http.StatusAccepted {
		t.Fatalf("Start acknowledged an engine that exited at publication: %s", raw)
	}
	if s, ok := h.reg.Get(resp.ID); !ok || s.State != "postgame" {
		t.Fatalf("listing after the refused start = %+v, %v", s, ok)
	}
}
