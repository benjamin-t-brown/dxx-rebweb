package rooms

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func dropSocket(lc *lobbyConn) { _ = lc.conn.Close(websocket.StatusNormalClosure, "") }

func hostTokenFrames(lc *lobbyConn) int {
	lc.mu.Lock()
	defer lc.mu.Unlock()
	n := 0
	for _, raw := range lc.raw {
		if strings.Contains(raw, `"host_token"`) {
			n++
		}
	}
	return n
}

// waitRoomGone polls until the room is removed.
func waitRoomGone(t *testing.T, h *harness, id string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !roomGone(h, id) {
		if time.Now().After(deadline) {
			t.Fatal("room was not removed")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestHostReconnectKeepsRoleAndToken(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	setGrace(h, time.Minute)
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	guest.waitState("two", func(ev map[string]any) bool { return len(players(ev)) == 2 })
	dropSocket(host)
	away := guest.waitState("host away", func(ev map[string]any) bool { return ev["host_away"] == true })
	if away["host"] != "" {
		t.Fatalf("host named during the grace: %v", away["host"])
	}
	back, _, err := dialLobby(t, srv, resp.ID, "Hostie", "", resp.HostToken)
	if err != nil {
		t.Fatal(err)
	}
	st := guest.waitState("host back", func(ev map[string]any) bool { return ev["host"] == "Hostie" })
	if st["host_away"] != nil {
		t.Fatalf("still away: %v", st)
	}
	if hostTokenFrames(guest) != 0 || hostTokenFrames(back) != 0 {
		t.Fatal("a host_token frame was sent although nobody was promoted")
	}
	if status, _, raw := api(t, srv, "PATCH", "/api/rooms/"+resp.ID, resp.HostToken, `{"kill_goal":20}`); status != http.StatusOK {
		t.Fatalf("the old token stopped working: %d %s", status, raw)
	}
}

func TestHostReconnectByFirstMessageClaim(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	setGrace(h, time.Minute)
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	guest.waitState("two", func(ev map[string]any) bool { return len(players(ev)) == 2 })
	dropSocket(host)
	guest.waitState("host away", func(ev map[string]any) bool { return ev["host_away"] == true })
	back, _, err := dialLobby(t, srv, resp.ID, "Hostie", "", "")
	if err != nil {
		t.Fatal(err)
	}
	back.send(`{"type":"auth","host_token":"` + resp.HostToken + `"}`)
	guest.waitState("host back", func(ev map[string]any) bool { return ev["host"] == "Hostie" && ev["host_away"] == nil })
}

func TestHostGraceExpiryPromotesLongestPresentMember(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	setGrace(h, 150*time.Millisecond)
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	guest.waitState("two", func(ev map[string]any) bool { return len(players(ev)) == 2 })
	dropSocket(host)
	guest.waitState("host away", func(ev map[string]any) bool { return ev["host_away"] == true })
	tok := guest.next("host_token")
	if tok["token"] == "" || tok["token"] == resp.HostToken {
		t.Fatalf("promotion token: %v", tok)
	}
	guest.waitState("guest hosts", func(ev map[string]any) bool { return ev["host"] == "Guest" && ev["host_away"] == nil })
	if status, _, _ := api(t, srv, "PATCH", "/api/rooms/"+resp.ID, resp.HostToken, `{"kill_goal":20}`); status != http.StatusForbidden {
		t.Fatalf("the old host token still works: %d", status)
	}
}

func TestSoloLobbySurvivesHostRefreshAndReapSkipsIt(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true, StartupGraceSec: 1})
	setGrace(h, time.Minute)
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	dropSocket(host)
	deadline := time.Now().Add(5 * time.Second)
	for {
		h.m.mu.Lock()
		away := h.m.rooms[resp.ID] != nil && h.m.rooms[resp.ID].lobby.hostAway
		h.m.mu.Unlock()
		if away {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("host drop was not noticed")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if roomGone(h, resp.ID) {
		t.Fatal("a solo lobby was deleted by its host's refresh")
	}
	h.m.reapOnce(time.Now().Add(time.Hour))
	if roomGone(h, resp.ID) {
		t.Fatal("reapLobby removed a lobby inside the host's grace")
	}
	back, _, err := dialLobby(t, srv, resp.ID, "Hostie", "", resp.HostToken)
	if err != nil {
		t.Fatal(err)
	}
	back.waitState("host back", func(ev map[string]any) bool { return ev["host"] == "Hostie" && ev["host_away"] == nil })
}

func TestSoloLobbyEndsWhenGraceExpires(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	setGrace(h, 100*time.Millisecond)
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	dropSocket(host)
	waitRoomGone(t, h, resp.ID)
}

func TestHostDropMidCountdownCancelsAndHostCanStartAgain(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	setStep(h, 200*time.Millisecond)
	setGrace(h, time.Minute)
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
	dropSocket(host)
	c := guest.waitFor("cancel line", func(ev map[string]any) bool {
		return ev["type"] == "chat" && ev["text"] == "Countdown cancelled."
	})
	if c["cue"] != nil {
		t.Fatalf("cancel line has a cue: %v", c)
	}
	quiet(guest, 600*time.Millisecond, "starting")
	h.m.mu.Lock()
	spawned := h.m.rooms[resp.ID].proc != nil
	h.m.mu.Unlock()
	if spawned {
		t.Fatal("a server was spawned after the cancel")
	}
	back, _, err := dialLobby(t, srv, resp.ID, "Hostie", "", resp.HostToken)
	if err != nil {
		t.Fatal(err)
	}
	back.waitState("host back", func(ev map[string]any) bool { return ev["host"] == "Hostie" })
	setStep(h, time.Millisecond)
	if status, _, raw := startRound(t, h, srv, startPath(resp.ID), resp.HostToken); status != http.StatusAccepted {
		t.Fatalf("start again: %d %s", status, raw)
	}
	guest.next("starting")
}

// A member who reloads after the go line is already rostered; the match still
// remembers their identity.
func TestMemberRefreshInSpawnWindowStaysRostered(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	release := make(chan struct{})
	h.m.beforeCommit = func(*room) { <-release }
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	guest.waitState("two", func(ev map[string]any) bool { return len(players(ev)) == 2 })
	h.m.mu.Lock()
	for _, mem := range h.m.rooms[resp.ID].lobby.members {
		mem.sid = "sid-" + mem.name
	}
	h.m.mu.Unlock()
	if status, _, _ := api(t, srv, "POST", startPath(resp.ID), resp.HostToken, ""); status != http.StatusAccepted {
		t.Fatalf("start: %d", status)
	}
	guest.waitFor("go line", func(ev map[string]any) bool { return ev["type"] == "chat" && ev["cue"] == "go" })
	dropSocket(guest)
	deadline := time.Now().Add(5 * time.Second)
	for {
		h.m.mu.Lock()
		left := len(h.m.rooms[resp.ID].lobby.members)
		h.m.mu.Unlock()
		if left == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("guest never left")
		}
		time.Sleep(5 * time.Millisecond)
	}
	// The reloaded browser cannot be seated while the game starts.
	if _, resp2, err := dialLobby(t, srv, resp.ID, "Guest", "", ""); err == nil || resp2 == nil || resp2.StatusCode != http.StatusConflict {
		t.Fatalf("seating during the start: %v %v", resp2, err)
	}
	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	rosters := len(r.joinRoster)
	hold := len(r.startHoldRoster)
	h.m.mu.Unlock()
	if rosters != 2 || hold != 2 {
		t.Fatalf("rosters after the guest left: joinRoster %d, start hold %d, want 2 and 2", rosters, hold)
	}
	close(release)
	host.next("starting")
	h.m.launches.Wait()
	h.m.mu.Lock()
	_, remembered := r.roster["s:sid-Guest"]
	h.m.mu.Unlock()
	if !remembered {
		t.Fatal("the guest who reloaded was not remembered by the match")
	}
}
