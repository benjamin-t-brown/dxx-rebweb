package rooms

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// chatsUntil returns the chat events a socket sees before its first event of type
// stop, which is consumed too.
func chatsUntil(lc *lobbyConn, stop string) (chats []map[string]any) {
	lc.t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case ev, ok := <-lc.events:
			if !ok {
				lc.t.Fatalf("socket closed while waiting for %s", stop)
			}
			switch ev["type"] {
			case stop:
				return chats
			case "chat":
				chats = append(chats, ev)
			}
		case <-deadline:
			lc.t.Fatalf("timed out waiting for %s", stop)
		}
	}
}

// nextChatText waits for the next chat event and returns it.
func nextChat(lc *lobbyConn) map[string]any {
	lc.t.Helper()
	return lc.next("chat")
}

// quiet fails when an event of a type in bad arrives within d.
func quiet(lc *lobbyConn, d time.Duration, bad ...string) {
	lc.t.Helper()
	timer := time.After(d)
	for {
		select {
		case ev, ok := <-lc.events:
			if !ok {
				return
			}
			for _, b := range bad {
				if ev["type"] == b {
					lc.t.Fatalf("unexpected %s event: %v", b, ev)
				}
			}
		case <-timer:
			return
		}
	}
}

func setStep(h *harness, d time.Duration) {
	h.m.mu.Lock()
	h.m.cdStep = d
	h.m.mu.Unlock()
}

func setGrace(h *harness, d time.Duration) {
	h.m.mu.Lock()
	h.m.hostGrace = d
	h.m.mu.Unlock()
}

func startPath(id string) string  { return "/api/rooms/" + id + "/start" }
func cancelPath(id string) string { return "/api/rooms/" + id + "/start/cancel" }

func TestCountdownRunsThenLaunches(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	guest.waitState("two", func(ev map[string]any) bool { return len(players(ev)) == 2 })
	status, body, raw := api(t, srv, "POST", startPath(resp.ID), resp.HostToken, "")
	if status != http.StatusAccepted || body["countdown"] != float64(3) {
		t.Fatalf("start: %d %s", status, raw)
	}
	wantText := []string{"Game is starting...", "3", "2", "1", "Prepare for Descent!"}
	wantCue := []any{nil, "countdown", "countdown", "countdown", "go"}
	for name, lc := range map[string]*lobbyConn{"host": host, "guest": guest} {
		var chats []map[string]any
		for _, c := range chatsUntil(lc, "starting") {
			if c["cue"] != presenceCue {
				chats = append(chats, c)
			}
		}
		if len(chats) != 5 {
			t.Fatalf("%s saw %d lines before starting: %v", name, len(chats), chats)
		}
		for i, c := range chats {
			if c["text"] != wantText[i] || c["cue"] != wantCue[i] || c["from"] != "" || c["badge"] != "" {
				t.Fatalf("%s line %d = %v", name, i, c)
			}
		}
	}
	h.m.launches.Wait()
	// The lines are history too, with their cues.
	h.m.mu.Lock()
	hist := h.m.rooms[resp.ID].chatHistory.snapshot()
	h.m.mu.Unlock()
	if len(hist) != 7 || hist[6].Cue != "go" || hist[2].Cue != "" || hist[3].Cue != "countdown" {
		t.Fatalf("history: %+v", hist)
	}
}

func TestCountdownCancelByHost(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	setStep(h, 300*time.Millisecond)
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	if status, _, raw := api(t, srv, "POST", startPath(resp.ID), resp.HostToken, ""); status != http.StatusAccepted {
		t.Fatalf("start: %d %s", status, raw)
	}
	if c := nextChat(host); c["text"] != "Game is starting..." || c["cue"] != nil {
		t.Fatalf("intro line: %v", c)
	}
	if c := nextChat(host); c["text"] != "3" {
		t.Fatalf("first line: %v", c)
	}
	host.waitState("countdown flag", func(ev map[string]any) bool { return ev["countdown"] == true })
	if status, _, _ := api(t, srv, "POST", cancelPath(resp.ID), "", ""); status != http.StatusForbidden {
		t.Fatalf("cancel without a host token: %d", status)
	}
	if status, _, _ := api(t, srv, "POST", cancelPath(resp.ID), "not-the-token", ""); status != http.StatusForbidden {
		t.Fatalf("cancel with a wrong token: %d", status)
	}
	if status, _, raw := api(t, srv, "POST", cancelPath(resp.ID), resp.HostToken, ""); status != http.StatusOK {
		t.Fatalf("cancel: %d %s", status, raw)
	}
	c := nextChat(host)
	if c["text"] != "Countdown cancelled by the host." || c["cue"] != nil {
		t.Fatalf("cancel line: %v", c)
	}
	host.waitState("flag cleared", func(ev map[string]any) bool { return ev["countdown"] == nil })
	quiet(host, 750*time.Millisecond, "starting", "chat")
	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	idle := r != nil && r.lobby != nil && !r.lobby.starting && r.lobby.cd == nil && r.proc == nil && r.rpc == ""
	h.m.mu.Unlock()
	if !idle {
		t.Fatal("cancelled countdown left the lobby busy or spawned a server")
	}
	if status, _, _ := api(t, srv, "POST", cancelPath(resp.ID), resp.HostToken, ""); status != http.StatusConflict {
		t.Fatalf("cancel when idle: %d", status)
	}
	setStep(h, time.Millisecond)
	if status, _, raw := startRound(t, h, srv, startPath(resp.ID), resp.HostToken); status != http.StatusAccepted {
		t.Fatalf("restart: %d %s", status, raw)
	}
	host.next("starting")
}

func TestCountdownCancelAndCloseAfterGoLine(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	release := make(chan struct{})
	h.m.beforeCommit = func(*room) { <-release }
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	if status, _, _ := api(t, srv, "POST", startPath(resp.ID), resp.HostToken, ""); status != http.StatusAccepted {
		t.Fatalf("start: %d", status)
	}
	host.waitFor("go line", func(ev map[string]any) bool { return ev["type"] == "chat" && ev["cue"] == "go" })
	if status, _, _ := api(t, srv, "POST", cancelPath(resp.ID), resp.HostToken, ""); status != http.StatusConflict {
		t.Fatalf("cancel after go: %d", status)
	}
	if status, _, _ := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/close", resp.HostToken, ""); status != http.StatusConflict {
		t.Fatalf("close after go: %d", status)
	}
	close(release)
	host.next("starting")
	h.m.launches.Wait()
}

func TestCountdownCloseClosesTheLobby(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	setStep(h, 300*time.Millisecond)
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	guest.waitState("two", func(ev map[string]any) bool { return len(players(ev)) == 2 })
	if status, _, _ := api(t, srv, "POST", startPath(resp.ID), resp.HostToken, ""); status != http.StatusAccepted {
		t.Fatalf("start: %d", status)
	}
	nextChat(guest)
	if status, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/close", resp.HostToken, ""); status != http.StatusOK {
		t.Fatalf("close during the countdown: %d %s", status, raw)
	}
	if ev := guest.next("closed"); ev["message"] != "The host ended the lobby." {
		t.Fatalf("guest closed event = %v", ev)
	}
	host.waitClosed()
	h.m.launches.Wait()
	if !roomGone(h, resp.ID) {
		t.Fatal("room survived the close")
	}
}

func TestCountdownRefusesPatchAndKick(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	setStep(h, 300*time.Millisecond)
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	guest.waitState("two", func(ev map[string]any) bool { return len(players(ev)) == 2 })
	if status, _, _ := api(t, srv, "POST", startPath(resp.ID), resp.HostToken, ""); status != http.StatusAccepted {
		t.Fatalf("start: %d", status)
	}
	nextChat(host)
	for _, c := range []struct{ method, path, body string }{
		{"PATCH", "/api/rooms/" + resp.ID, `{"kill_goal":20}`},
		{"POST", "/api/rooms/" + resp.ID + "/kick", `{"callsign":"Guest"}`},
	} {
		status, _, raw := api(t, srv, c.method, c.path, resp.HostToken, c.body)
		if status != http.StatusConflict || !strings.Contains(raw, "the countdown is running") {
			t.Fatalf("%s %s during countdown: %d %s", c.method, c.path, status, raw)
		}
	}
	if status, _, _ := api(t, srv, "POST", startPath(resp.ID), resp.HostToken, ""); status != http.StatusConflict {
		t.Fatalf("second start during the countdown: %d", status)
	}
	if status, _, _ := api(t, srv, "POST", cancelPath(resp.ID), resp.HostToken, ""); status != http.StatusOK {
		t.Fatalf("cancel: %d", status)
	}
	// Members may chat and a late guest may join while it counts.
	if status, _, raw := api(t, srv, "PATCH", "/api/rooms/"+resp.ID, resp.HostToken, `{"kill_goal":20}`); status != http.StatusOK {
		t.Fatalf("patch after cancel: %d %s", status, raw)
	}
}

func TestCountdownEmptyingTheLobbyCancels(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	setStep(h, 150*time.Millisecond)
	setGrace(h, time.Minute)
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	if status, _, _ := api(t, srv, "POST", startPath(resp.ID), resp.HostToken, ""); status != http.StatusAccepted {
		t.Fatalf("start: %d", status)
	}
	nextChat(host)
	_ = host.conn.Close(websocket.StatusNormalClosure, "")
	h.m.launches.Wait() // the countdown ends with the cancel
	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	var last chatLine
	if r != nil {
		hist := r.chatHistory.snapshot()
		last = hist[len(hist)-1]
	}
	spawned := r != nil && r.proc != nil
	h.m.mu.Unlock()
	if r == nil || spawned || last.Text != "Countdown cancelled." || last.Cue != "" {
		t.Fatalf("after the host dropped: room %v spawned %v last line %+v", r != nil, spawned, last)
	}
}
