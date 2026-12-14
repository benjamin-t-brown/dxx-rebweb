package rooms

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/dxx-rebirth/dxx-gateway/internal/registry"
)

// lobbyRequest is a staging lobby for the d2 campaign.
func lobbyRequest() Request {
	return Request{Game: "d2", Name: "Lab Lobby", Mode: "anarchy", MaxPlayers: 3, KillGoal: 15, TimeLimit: 10, WaitInLobby: true}
}

const lobbyIP = "198.51.100.20"

// newLobbyHarness is a manager with its HTTP routes mounted on a test server.
func newLobbyHarness(t *testing.T, cfg Config) (*harness, *httptest.Server) {
	t.Helper()
	if cfg.MaxRooms == 0 {
		cfg.MaxRooms = 8
	}
	if cfg.MaxRoomsPerIP == 0 {
		cfg.MaxRoomsPerIP = 8
	}
	h := newHarness(t, cfg, nil)
	mux := http.NewServeMux()
	h.m.Register(mux)
	h.reg.Register(mux)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return h, srv
}

// lobbyConn is a player's lobby socket.  A reader goroutine queues every event,
// and keeps the raw frames for leak checks.
type lobbyConn struct {
	t      *testing.T
	conn   *websocket.Conn
	events chan map[string]any
	mu     sync.Mutex
	raw    []string
}

func dialLobby(t *testing.T, srv *httptest.Server, id, callsign, token, hostToken string) (*lobbyConn, *http.Response, error) {
	t.Helper()
	q := url.Values{"callsign": {callsign}}
	if token != "" {
		q.Set("token", token)
	}
	var hdr http.Header
	if hostToken != "" {
		hdr = http.Header{"X-Host-Token": {hostToken}}
	}
	u := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws/lobby/" + id + "?" + q.Encode()
	c, resp, err := websocket.Dial(t.Context(), u, &websocket.DialOptions{HTTPHeader: hdr})
	if err != nil {
		return nil, resp, err
	}
	lc := &lobbyConn{t: t, conn: c, events: make(chan map[string]any, 1024)}
	go lc.read()
	t.Cleanup(func() { _ = c.CloseNow() })
	return lc, resp, nil
}

func (lc *lobbyConn) read() {
	defer close(lc.events)
	for {
		_, data, err := lc.conn.Read(lc.t.Context())
		if err != nil {
			return
		}
		lc.mu.Lock()
		lc.raw = append(lc.raw, string(data))
		lc.mu.Unlock()
		var ev map[string]any
		_ = json.Unmarshal(data, &ev)
		lc.events <- ev
	}
}

func (lc *lobbyConn) send(s string) {
	lc.t.Helper()
	if err := lc.conn.Write(lc.t.Context(), websocket.MessageText, []byte(s)); err != nil {
		lc.t.Fatalf("send %s: %v", s, err)
	}
}

// waitFor returns the first event that satisfies pred, failing on a timeout or a closed socket.
func (lc *lobbyConn) waitFor(what string, pred func(map[string]any) bool) map[string]any {
	lc.t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case ev, ok := <-lc.events:
			if !ok {
				lc.t.Fatalf("socket closed while waiting for %s", what)
			}
			if pred(ev) {
				return ev
			}
		case <-deadline:
			lc.t.Fatalf("timed out waiting for %s", what)
		}
	}
}

func (lc *lobbyConn) next(typ string) map[string]any {
	lc.t.Helper()
	return lc.waitFor(typ, func(ev map[string]any) bool { return ev["type"] == typ })
}

func (lc *lobbyConn) waitState(what string, pred func(map[string]any) bool) map[string]any {
	lc.t.Helper()
	return lc.waitFor("state "+what, func(ev map[string]any) bool { return ev["type"] == "state" && pred(ev) })
}

// waitClosed fails unless the server ends the socket within five seconds.  Events
// still queued are discarded.
func (lc *lobbyConn) waitClosed() {
	lc.t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case _, ok := <-lc.events:
			if !ok {
				return
			}
		case <-deadline:
			lc.t.Fatal("socket still open")
		}
	}
}

func (lc *lobbyConn) frames() []string {
	lc.mu.Lock()
	defer lc.mu.Unlock()
	return append([]string(nil), lc.raw...)
}

func players(ev map[string]any) []any {
	list, _ := ev["players"].([]any)
	return list
}

func hasPlayer(ev map[string]any, name string) bool {
	for _, p := range players(ev) {
		if p.(map[string]any)["name"] == name {
			return true
		}
	}
	return false
}

// api calls the lobby HTTP API as hostTok (empty sends no X-Host-Token).
// startRound posts Start and, once it is accepted, waits for the countdown and the
// launch behind it to finish.  Other statuses are returned as they came.
func startRound(t *testing.T, h *harness, srv *httptest.Server, path, hostTok string) (int, map[string]any, string) {
	t.Helper()
	status, body, raw := api(t, srv, "POST", path, hostTok, "")
	if status == http.StatusAccepted {
		h.m.launches.Wait()
	}
	return status, body, raw
}

func api(t *testing.T, srv *httptest.Server, method, path, hostTok, body string) (int, map[string]any, string) {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), method, srv.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if hostTok != "" {
		req.Header.Set("X-Host-Token", hostTok)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return resp.StatusCode, out, string(raw)
}

func createLobby(t *testing.T, h *harness, req Request) Response {
	t.Helper()
	resp, err := h.m.Create(t.Context(), lobbyIP, req)
	if err != nil {
		t.Fatal(err)
	}
	if !resp.Lobby || resp.HostToken == "" {
		t.Fatalf("not a lobby with a host token: %+v", resp)
	}
	return resp
}

// listed returns the server browser entry for id, if it is listed.
func listed(h *harness, id string) (registry.Server, bool) {
	for _, s := range h.reg.Servers() {
		if s.ID == id {
			return s, true
		}
	}
	return registry.Server{}, false
}

func roomGone(h *harness, id string) bool {
	h.m.mu.Lock()
	defer h.m.mu.Unlock()
	return h.m.rooms[id] == nil
}

// hostedLobby creates a lobby and seats its host, who claims the role with the
// host token as a first message.
func hostedLobby(t *testing.T, h *harness, srv *httptest.Server, req Request, callsign string) (Response, *lobbyConn) {
	t.Helper()
	resp := createLobby(t, h, req)
	host, _, err := dialLobby(t, srv, resp.ID, callsign, resp.Token, "")
	if err != nil {
		t.Fatal(err)
	}
	host.send(`{"type":"auth","host_token":"` + resp.HostToken + `"}`)
	host.waitState("host claimed", func(ev map[string]any) bool { return ev["host"] == callsign })
	return resp, host
}

func TestLobbyCreateListsWithoutSpawning(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp := createLobby(t, h, lobbyRequest())
	if resp.Token != "" || resp.PasswordRequired || !strings.HasSuffix(resp.WSURL, "/ws/lobby/"+resp.ID) {
		t.Fatalf("open lobby response: %+v", resp)
	}
	if _, err := os.Stat(filepath.Join(h.work, resp.ID)); !os.IsNotExist(err) {
		t.Fatal("a staging lobby started a dedicated server directory")
	}
	s, ok := listed(h, resp.ID)
	if !ok || s.State != "lobby" || !s.Online || s.Players != 0 || s.MaxPlayers != 3 || s.Mode != "anarchy" ||
		s.Name != "Lab Lobby" || s.Game != "d2x" || s.PasswordRequired || s.Shareware {
		t.Fatalf("lobby listing: %+v", s)
	}
	status, body, raw := api(t, srv, "GET", "/api/servers", "", "")
	if status != http.StatusOK || strings.Contains(raw, resp.HostToken) {
		t.Fatalf("server browser: %d %s", status, raw)
	}
	found := false
	for _, e := range body["servers"].([]any) {
		if e.(map[string]any)["id"] == resp.ID && e.(map[string]any)["state"] == "lobby" {
			found = true
		}
	}
	if !found {
		t.Fatalf("GET /api/servers does not list the lobby as state lobby: %s", raw)
	}
}

func TestLobbyTeamDamage(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	req := lobbyRequest()
	req.Mode = "capture_flag"
	resp, host := hostedLobby(t, h, srv, req, "Ace")
	if !resp.TeamDamage {
		t.Fatalf("staging lobby should default to team damage on: %+v", resp)
	}
	path := "/api/rooms/" + resp.ID
	for _, patch := range []struct {
		body string
		want bool
	}{
		{`{"team_damage":false}`, false},
		{`{"kill_goal":20}`, false},
		{`{"team_damage":true}`, true},
		{`{"team_damage":false}`, false},
	} {
		status, state, raw := api(t, srv, "PATCH", path, resp.HostToken, patch.body)
		if status != http.StatusOK || state["team_damage"] != patch.want {
			t.Fatalf("PATCH %s: %d %s, want team_damage=%v", patch.body, status, raw, patch.want)
		}
		host.waitState("team damage update", func(ev map[string]any) bool { return ev["team_damage"] == patch.want })
	}
	if status, _, raw := startRound(t, h, srv, path+"/start", resp.HostToken); status != http.StatusAccepted {
		t.Fatalf("start: %d %s", status, raw)
	}
	raw, err := os.ReadFile(filepath.Join(h.work, resp.ID, "server.json"))
	if err != nil {
		t.Fatal(err)
	}
	var cfg map[string]any
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg["team_damage"] != false {
		t.Fatalf("server.json team_damage = %v, want false after PATCH", cfg["team_damage"])
	}
}

func TestLobbyReactorInvincible(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	req := lobbyRequest()
	req.Mode = "capture_flag"
	resp, host := hostedLobby(t, h, srv, req, "Ace")
	if resp.ReactorInvincible {
		t.Fatal("reactor invincibility should default to false in a staging lobby")
	}
	path := "/api/rooms/" + resp.ID
	for _, patch := range []struct {
		body string
		want bool
	}{
		{`{"time_limit":15}`, false},
		{`{"reactor_invincible":true}`, true},
		{`{"kill_goal":20}`, true},
		{`{"mode":"coop"}`, false},
		{`{"mode":"hoard"}`, false},
		{`{"mode":"anarchy"}`, true},
		{`{"reactor_invincible":false}`, false},
		{`{"reactor_invincible":true}`, true},
	} {
		status, state, raw := api(t, srv, "PATCH", path, resp.HostToken, patch.body)
		if status != http.StatusOK || state["reactor_invincible"] != patch.want {
			t.Fatalf("PATCH %s: %d %s, want reactor_invincible=%v", patch.body, status, raw, patch.want)
		}
		host.waitState("reactor invincibility update", func(ev map[string]any) bool { return ev["reactor_invincible"] == patch.want })
	}
	if status, _, raw := startRound(t, h, srv, path+"/start", resp.HostToken); status != http.StatusAccepted {
		t.Fatalf("start: %d %s", status, raw)
	}
	raw, err := os.ReadFile(filepath.Join(h.work, resp.ID, "server.json"))
	if err != nil {
		t.Fatal(err)
	}
	var cfg serverConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	if !cfg.ReactorInvincible {
		t.Fatal("server.json should enable reactor invincibility after PATCH")
	}
}

func TestLobbyPasswordGatesJoin(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	req := lobbyRequest()
	req.Password = "sesame"
	resp := createLobby(t, h, req)
	if !resp.PasswordRequired || resp.Token == "" {
		t.Fatalf("passworded lobby without a creator token: %+v", resp)
	}
	if s, _ := listed(h, resp.ID); !s.PasswordRequired {
		t.Fatal("lobby listing hides the password requirement")
	}
	if _, r, err := dialLobby(t, srv, resp.ID, "Guest", "", ""); err == nil || r == nil || r.StatusCode != http.StatusForbidden {
		t.Fatalf("join without a token: %v %v", r, err)
	}
	if status, _, _ := api(t, srv, "POST", "/api/servers/"+resp.ID+"/auth", "", `{"password":"nope"}`); status != http.StatusUnauthorized {
		t.Fatalf("wrong password: %d", status)
	}
	status, body, _ := api(t, srv, "POST", "/api/servers/"+resp.ID+"/auth", "", `{"password":"sesame"}`)
	tok, _ := body["token"].(string)
	if status != http.StatusOK || tok == "" {
		t.Fatalf("correct password: %d %v", status, body)
	}
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", tok, "")
	if err != nil {
		t.Fatalf("join with the login token: %v", err)
	}
	guest.waitState("guest joined", func(ev map[string]any) bool { return hasPlayer(ev, "Guest") })
	if _, r, err := dialLobby(t, srv, resp.ID, "Replay", tok, ""); err == nil || r.StatusCode != http.StatusForbidden {
		t.Fatalf("replayed token accepted: %v", err)
	}
}

func TestLobbyRosterChatAndHostClaim(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	st := host.waitState("two players", func(ev map[string]any) bool { return len(players(ev)) == 2 })
	if st["host"] != "Hostie" || !hasPlayer(st, "Guest") || st["max_players"] != 3.0 || st["mode"] != "anarchy" {
		t.Fatalf("roster: %v", st)
	}
	guest.waitState("guest sees roster", func(ev map[string]any) bool { return len(players(ev)) == 2 })
	guest.send(`{"type":"chat","text":"  hello\u0007 there  "}`)
	for _, c := range []*lobbyConn{host, guest} {
		ev := c.waitFor("chat", func(ev map[string]any) bool { return ev["type"] == "chat" })
		if ev["from"] != "Guest" || ev["text"] != "hello there" {
			t.Fatalf("chat: %v", ev)
		}
	}
	// The host token never leaves the host's socket, and the browser never sees it.
	for _, c := range []*lobbyConn{host, guest} {
		for _, f := range c.frames() {
			if strings.Contains(f, resp.HostToken) && !strings.Contains(f, `"host_token"`) {
				t.Fatalf("host token leaked: %s", f)
			}
		}
	}
	if _, _, raw := api(t, srv, "GET", "/api/servers", "", ""); strings.Contains(raw, resp.HostToken) {
		t.Fatal("host token leaked into the server browser")
	}
	// A second claimant with the same token is refused; a guest cannot claim it at all.
	guest.send(`{"type":"auth","host_token":"` + resp.HostToken + `"}`)
	guest.next("error")
}

func TestLobbyChatIsRateLimited(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, _ := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < chatBurst+1; i++ {
		guest.send(`{"type":"chat","text":"spam"}`)
	}
	guest.next("error")
	chats := 0
	for _, f := range guest.frames() {
		if strings.Contains(f, `"type":"chat"`) {
			chats++
		}
	}
	if chats != chatBurst {
		t.Fatalf("delivered %d chats, want %d", chats, chatBurst)
	}
}

func TestLobbyHostOnlyActions(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	guest.waitState("guest joined", func(ev map[string]any) bool { return len(players(ev)) == 2 })
	base := "/api/rooms/" + resp.ID
	actions := []struct{ method, path, body string }{
		{"PATCH", base, `{"kill_goal":5}`},
		{"POST", base + "/start", ""},
		{"POST", base + "/kick", `{"callsign":"Guest"}`},
		{"POST", base + "/close", ""},
	}
	for _, tok := range []string{"", "not-the-token", "x"} {
		for _, a := range actions {
			if status, _, raw := api(t, srv, a.method, a.path, tok, a.body); status != http.StatusForbidden {
				t.Fatalf("%s %s with token %q: %d %s", a.method, a.path, tok, status, raw)
			}
		}
	}
	// A guest sending the host token over the socket cannot take the host role.
	guest.send(`{"type":"auth","host_token":"` + resp.HostToken + `"}`)
	if ev := guest.next("error"); !strings.Contains(ev["message"].(string), "host") {
		t.Fatalf("guest host claim: %v", ev)
	}
	// A socket presenting the host token in the upgrade header is refused while the host holds the role.
	if _, r, err := dialLobby(t, srv, resp.ID, "Sneaky", "", resp.HostToken); err == nil || r.StatusCode != http.StatusForbidden {
		t.Fatalf("second host via header: %v", err)
	}
	host.waitState("unchanged", func(ev map[string]any) bool { return ev["host"] == "Hostie" })
	if s, _ := listed(h, resp.ID); s.State != "lobby" || s.Players != 2 {
		t.Fatalf("lobby changed by a guest: %+v", s)
	}
}

func TestLobbyHostSettingsUpdate(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	req := lobbyRequest()
	req.MaxPlayers = 4
	resp, host := hostedLobby(t, h, srv, req, "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	third, _, err := dialLobby(t, srv, resp.ID, "Third", "", "")
	if err != nil {
		t.Fatal(err)
	}
	third.waitState("three players", func(ev map[string]any) bool { return len(players(ev)) == 3 })
	base := "/api/rooms/" + resp.ID

	status, body, raw := api(t, srv, "PATCH", base, resp.HostToken, `{"kill_goal":30,"mode":"team_anarchy","max_players":5}`)
	if status != http.StatusOK || body["kill_goal"] != 30.0 || body["mode"] != "team_anarchy" {
		t.Fatalf("patch: %d %s", status, raw)
	}
	guest.waitState("settings broadcast", func(ev map[string]any) bool { return ev["kill_goal"] == 30.0 && ev["mode"] == "team_anarchy" })
	if s, _ := listed(h, resp.ID); s.Mode != "team_anarchy" || s.MaxPlayers != 5 {
		t.Fatalf("listing not updated: %+v", s)
	}
	if status, _, _ := api(t, srv, "PATCH", base, resp.HostToken, `{"max_players":2}`); status != http.StatusConflict {
		t.Fatalf("max_players below the roster: %d", status)
	}
	if status, _, _ := api(t, srv, "PATCH", base, resp.HostToken, `{"password":"`+strings.Repeat("p", 65)+`"}`); status != http.StatusBadRequest {
		t.Fatalf("over-long password: %d", status)
	}
	if status, _, _ := api(t, srv, "PATCH", base, resp.HostToken, `{"mode":"bogus"}`); status != http.StatusBadRequest {
		t.Fatalf("bad mode: %d", status)
	}
	if status, _, _ := api(t, srv, "PATCH", base, resp.HostToken, `{"nope":1}`); status != http.StatusBadRequest {
		t.Fatalf("unknown field: %d", status)
	}
	// A new map starts at its first level, and the guests see the map's title.
	status, body, raw = api(t, srv, "PATCH", base, resp.HostToken, `{"mission":"adak"}`)
	if status != http.StatusOK || body["mission_title"] != "Adak" || body["level"] != 1.0 {
		t.Fatalf("mission change: %d %s", status, raw)
	}
	guest.waitState("map", func(ev map[string]any) bool { return ev["mission_title"] == "Adak" })
	// Setting a password protects the lobby at once.
	if status, _, _ := api(t, srv, "PATCH", base, resp.HostToken, `{"password":"new-pass"}`); status != http.StatusOK {
		t.Fatalf("password: %d", status)
	}
	if s, _ := listed(h, resp.ID); !s.PasswordRequired {
		t.Fatal("password set in the lobby does not protect it")
	}
	if _, r, err := dialLobby(t, srv, resp.ID, "Late", "", ""); err == nil || r.StatusCode != http.StatusForbidden {
		t.Fatalf("join after password set: %v", err)
	}
	_ = host
}

// The lobby keeps only the password's digest, in the auth store.  The room
// holds no copy of the plaintext, so a dump of gateway memory has none either.
func TestLobbyKeepsNoPlaintextPassword(t *testing.T) {
	h, _ := newLobbyHarness(t, Config{D2Retail: true})
	req := lobbyRequest()
	req.Password = "sesame"
	resp := createLobby(t, h, req)
	h.m.mu.Lock()
	lb := h.m.rooms[resp.ID].lobby
	kept := lb.req.Password + lb.v.password
	protected := lb.protected
	h.m.mu.Unlock()
	if kept != "" || !protected {
		t.Fatalf("lobby holds password %q, protected %v", kept, protected)
	}
	if _, err := h.auth.Login("198.51.100.99", resp.ID, "sesame"); err != nil {
		t.Fatalf("the auth store does not accept the lobby's password: %v", err)
	}
}

func TestLobbyKickRemovesGuest(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	pilot, _, err := dialLobby(t, srv, resp.ID, "Pilot", "", "")
	if err != nil {
		t.Fatal(err)
	}
	pilot.waitState("joined", func(ev map[string]any) bool { return hasPlayer(ev, "Pilot") })
	base := "/api/rooms/" + resp.ID
	if status, _, _ := api(t, srv, "POST", base+"/kick", resp.HostToken, `{"callsign":"Hostie"}`); status != http.StatusBadRequest {
		t.Fatalf("kicking the host: %d", status)
	}
	if status, _, _ := api(t, srv, "POST", base+"/kick", resp.HostToken, `{"callsign":"Nobody"}`); status != http.StatusNotFound {
		t.Fatalf("kicking a stranger: %d", status)
	}
	if status, _, raw := api(t, srv, "POST", base+"/kick", resp.HostToken, `{"callsign":"Pilot"}`); status != http.StatusOK {
		t.Fatalf("kick: %d %s", status, raw)
	}
	pilot.next("kicked")
	pilot.waitClosed()
	host.waitState("roster after kick", func(ev map[string]any) bool { return len(players(ev)) == 1 && !hasPlayer(ev, "Pilot") })
	// A kicked player may come back.
	if _, _, err := dialLobby(t, srv, resp.ID, "Pilot", "", ""); err != nil {
		t.Fatalf("rejoin after kick: %v", err)
	}
}

func TestLobbyCloseCancelsForEveryone(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	guest.waitState("joined", func(ev map[string]any) bool { return hasPlayer(ev, "Guest") })
	base := "/api/rooms/" + resp.ID
	if status, _, _ := api(t, srv, "POST", base+"/close", resp.HostToken, ""); status != http.StatusOK {
		t.Fatalf("close: %d", status)
	}
	if ev := guest.next("closed"); ev["message"] != "The host ended the lobby." {
		t.Fatalf("guest closed event = %v", ev)
	}
	host.waitClosed()
	if _, ok := listed(h, resp.ID); ok || !roomGone(h, resp.ID) {
		t.Fatal("cancelled lobby is still listed")
	}
	if status, _, _ := api(t, srv, "POST", base+"/close", resp.HostToken, ""); status != http.StatusNotFound {
		t.Fatalf("second close: %d", status)
	}
}

func TestLobbyEmptiedIsRemovedImmediately(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	guest.waitState("joined", func(ev map[string]any) bool { return hasPlayer(ev, "Guest") })
	_ = guest.conn.Close(websocket.StatusNormalClosure, "")
	host.waitState("guest left", func(ev map[string]any) bool { return len(players(ev)) == 1 })
	if _, ok := listed(h, resp.ID); !ok {
		t.Fatal("lobby removed while the host is still in it")
	}
	_ = host.conn.Close(websocket.StatusNormalClosure, "")
	waitUntil(t, "emptied lobby removed", func() bool { return roomGone(h, resp.ID) })
	if _, ok := listed(h, resp.ID); ok {
		t.Fatal("emptied lobby still listed")
	}
}

func TestLobbyHostLeavePromotesNextPlayer(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	guest.waitState("joined", func(ev map[string]any) bool { return hasPlayer(ev, "Guest") })
	_ = host.conn.Close(websocket.StatusNormalClosure, "")
	ev := guest.next("host_token")
	newTok, _ := ev["token"].(string)
	if newTok == "" || newTok == resp.HostToken {
		t.Fatalf("promotion did not issue a new host token: %v", ev)
	}
	guest.waitState("guest is host", func(st map[string]any) bool { return st["host"] == "Guest" && len(players(st)) == 1 })
	base := "/api/rooms/" + resp.ID
	if status, _, _ := api(t, srv, "PATCH", base, resp.HostToken, `{"kill_goal":9}`); status != http.StatusForbidden {
		t.Fatalf("old host token still works: %d", status)
	}
	if status, _, raw := api(t, srv, "PATCH", base, newTok, `{"kill_goal":9}`); status != http.StatusOK {
		t.Fatalf("new host token: %d %s", status, raw)
	}
}

func TestLobbyStartSpawnsServerAndSendsTokens(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	req := lobbyRequest()
	req.Password = "sesame"
	resp := createLobby(t, h, req)
	host, _, err := dialLobby(t, srv, resp.ID, "Hostie", resp.Token, "")
	if err != nil {
		t.Fatal(err)
	}
	host.send(`{"type":"auth","host_token":"` + resp.HostToken + `"}`)
	host.waitState("host", func(ev map[string]any) bool { return ev["host"] == "Hostie" })
	// The guest's join token comes from the auth endpoint's path: minted directly here.
	guestTok, err := h.auth.Issue(resp.ID)
	if err != nil {
		t.Fatal(err)
	}
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", guestTok, "")
	if err != nil {
		t.Fatal(err)
	}
	guest.waitState("two", func(ev map[string]any) bool { return len(players(ev)) == 2 })

	start := "/api/rooms/" + resp.ID + "/start"
	if status, _, _ := api(t, srv, "POST", start, "", ""); status != http.StatusForbidden {
		t.Fatalf("start without host token: %d", status)
	}
	if status, _, raw := startRound(t, h, srv, start, resp.HostToken); status != http.StatusAccepted {
		t.Fatalf("start: %d %s", status, raw)
	}
	wantURL := "wss://play.example.test/ws/game/" + resp.ID
	hostStart := host.next("starting")
	guestStart := guest.next("starting")
	if hostStart["ws_url"] != wantURL || guestStart["ws_url"] != wantURL {
		t.Fatalf("starting ws_url: %v / %v, want %s", hostStart["ws_url"], guestStart["ws_url"], wantURL)
	}
	hostTok, _ := hostStart["token"].(string)
	guestNew, _ := guestStart["token"].(string)
	if hostTok == "" || guestNew == "" || hostTok == guestNew {
		t.Fatalf("each member needs its own join token: %q %q", hostTok, guestNew)
	}
	if !h.auth.Consume(resp.ID, hostTok) || !h.auth.Consume(resp.ID, guestNew) {
		t.Fatal("starting tokens are not valid for the game socket")
	}
	host.waitClosed()
	guest.waitClosed()

	s, ok := listed(h, resp.ID)
	if !ok || s.State == "lobby" || !s.Online || !s.PasswordRequired {
		t.Fatalf("started game listing: %+v (listed %v)", s, ok)
	}
	if _, err := os.Stat(filepath.Join(h.work, resp.ID, "server.json")); err != nil {
		t.Fatalf("no dedicated server directory: %v", err)
	}
	if status, _, _ := startRound(t, h, srv, start, resp.HostToken); status != http.StatusConflict {
		t.Fatalf("second start: %d", status)
	}
}

// A lobby that stood past the startup grace must not have its new server reaped
// as empty before the members join it: the grace runs from the server's start.
func TestLobbyStartRestartsStartupGrace(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true, StartupGraceSec: 1})
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	h.m.mu.Lock()
	h.m.rooms[resp.ID].started = h.m.deps.Now().Add(-time.Minute) // the lobby has stood for a long time
	h.m.mu.Unlock()
	if status, _, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken); status != http.StatusAccepted {
		t.Fatalf("start: %d %s", status, raw)
	}
	host.next("starting")
	h.m.reapOnce(h.m.deps.Now())
	if roomGone(h, resp.ID) {
		t.Fatal("a freshly started server was reaped inside its startup grace")
	}
}

func TestLobbyStartNeedsAPlayer(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp := createLobby(t, h, lobbyRequest())
	if status, _, _ := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken); status != http.StatusConflict {
		t.Fatalf("start with nobody in the lobby: %d", status)
	}
}

func TestLobbyStartFailureClosesTheLobby(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	h.m.deps.Command = fakeCommand("incompatible")
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	if status, _, _ := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken); status != http.StatusAccepted {
		t.Fatalf("incompatible start: %d", status)
	}
	if ev := host.next("error"); !strings.Contains(fmt.Sprint(ev["message"]), "game data") {
		t.Fatalf("host error frame: %v", ev)
	}
	host.next("closed")
	if _, ok := listed(h, resp.ID); ok || !roomGone(h, resp.ID) {
		t.Fatal("failed lobby left behind")
	}
}

func TestLobbyUnjoinedLobbyReapedAfterGrace(t *testing.T) {
	h, _ := newLobbyHarness(t, Config{D2Retail: true, StartupGraceSec: 1})
	resp := createLobby(t, h, lobbyRequest())
	h.m.reapOnce(time.Now())
	if roomGone(h, resp.ID) {
		t.Fatal("unjoined lobby reaped inside its startup grace")
	}
	h.m.reapOnce(time.Now().Add(h.m.grace + time.Second))
	if !roomGone(h, resp.ID) {
		t.Fatal("unjoined lobby not reaped after its startup grace")
	}
	if _, ok := listed(h, resp.ID); ok {
		t.Fatal("reaped lobby still listed")
	}
}

// A lobby that someone joined ends at once when its last player leaves, even
// inside the startup grace period.
func TestLobbyEmptiedEndsInsideGrace(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true, StartupGraceSec: 1})
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	_ = host.conn.Close(websocket.StatusNormalClosure, "")
	waitUntil(t, "emptied lobby removed", func() bool { return roomGone(h, resp.ID) })
}

func TestLobbyCapacityNameAndCallsignRules(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	req := lobbyRequest()
	req.MaxPlayers = 2
	resp, _ := hostedLobby(t, h, srv, req, "Hostie")
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	guest.waitState("full", func(ev map[string]any) bool { return len(players(ev)) == 2 })
	if _, r, err := dialLobby(t, srv, resp.ID, "Third", "", ""); err == nil || r.StatusCode != http.StatusConflict {
		t.Fatalf("join a full lobby: %v", err)
	}
	if _, r, err := dialLobby(t, srv, resp.ID, "Guest", "", ""); err == nil || r.StatusCode != http.StatusConflict {
		t.Fatalf("duplicate callsign: %v", err)
	}
	if _, r, err := dialLobby(t, srv, resp.ID, "x", "", ""); err == nil || r.StatusCode != http.StatusBadRequest {
		t.Fatalf("one-character callsign: %v", err)
	}
	if _, r, err := dialLobby(t, srv, resp.ID, strings.Repeat("a", 21), "", ""); err == nil || r.StatusCode != http.StatusBadRequest {
		t.Fatalf("21-character callsign: %v", err)
	}
	if _, r, err := dialLobby(t, srv, "room-nope", "Pilot", "", ""); err == nil || r.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown lobby: %v", err)
	}
}

// A host re-entering over and over is rate limited per room, and that does not
// use up token issuance for another protected room.
func TestLobbyHostTokenRateLimitedPerRoom(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	req := lobbyRequest()
	req.Password = "sesame"
	a := createLobby(t, h, req)
	req.Name = "Other room"
	b := createLobby(t, h, req)
	pathA := "/api/rooms/" + a.ID + "/host-token"
	for i := 0; i < hostTokensPerMinute; i++ {
		if status, _, _ := api(t, srv, "POST", pathA, a.HostToken, ""); status != http.StatusOK {
			t.Fatalf("exchange %d: %d", i, status)
		}
	}
	if status, _, _ := api(t, srv, "POST", pathA, a.HostToken, ""); status != http.StatusTooManyRequests {
		t.Fatalf("exchange over the budget: %d", status)
	}
	status, body, _ := api(t, srv, "POST", "/api/rooms/"+b.ID+"/host-token", b.HostToken, "")
	if tok, _ := body["token"].(string); status != http.StatusOK || tok == "" {
		t.Fatalf("another room's host was limited by the first: %d %v", status, body)
	}
}

// A returning host enters a protected lobby with the host token instead of the
// password.  Guests, and a wrong, absent or stale host token, still need it.
func TestLobbyHostTokenReplacesPassword(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	req := lobbyRequest()
	req.Password = "sesame"
	resp := createLobby(t, h, req)
	path := "/api/rooms/" + resp.ID + "/host-token"
	for name, tok := range map[string]string{"absent": "", "wrong": "not-the-token"} {
		if status, body, _ := api(t, srv, "POST", path, tok, ""); status != http.StatusForbidden || body["token"] != nil {
			t.Fatalf("%s host token: %d %v", name, status, body)
		}
	}
	if status, _, _ := api(t, srv, "POST", "/api/servers/"+resp.ID+"/auth", resp.HostToken, `{"password":"nope"}`); status != http.StatusUnauthorized {
		t.Fatalf("the guest auth endpoint must keep checking the password: %d", status)
	}
	status, body, _ := api(t, srv, "POST", path, resp.HostToken, "")
	tok, _ := body["token"].(string)
	if status != http.StatusOK || tok == "" {
		t.Fatalf("host token: %d %v", status, body)
	}
	host, _, err := dialLobby(t, srv, resp.ID, "Hostie", tok, "")
	if err != nil {
		t.Fatalf("join with the host-issued token: %v", err)
	}
	host.send(`{"type":"auth","host_token":"` + resp.HostToken + `"}`)
	host.waitState("host claimed", func(ev map[string]any) bool { return ev["host"] == "Hostie" })
	if _, r, err := dialLobby(t, srv, resp.ID, "Replay", tok, ""); err == nil || r.StatusCode != http.StatusForbidden {
		t.Fatalf("the host-issued token was reusable: %v", err)
	}
	// A rotated (stale) token is refused.
	m := h.m
	m.mu.Lock()
	m.rooms[resp.ID].hostDigest = sha256.Sum256([]byte("rotated-host-token"))
	m.mu.Unlock()
	if status, _, _ := api(t, srv, "POST", path, resp.HostToken, ""); status != http.StatusForbidden {
		t.Fatalf("stale host token: %d", status)
	}
	// A socket that claims the host role with the stale token is told so, with a code the client acts on.
	_, authBody, _ := api(t, srv, "POST", "/api/servers/"+resp.ID+"/auth", "", `{"password":"sesame"}`)
	guestTok, _ := authBody["token"].(string)
	late, _, err := dialLobby(t, srv, resp.ID, "Former", guestTok, "")
	if err != nil {
		t.Fatal(err)
	}
	late.send(`{"type":"auth","host_token":"` + resp.HostToken + `"}`)
	if ev := late.next("error"); ev["code"] != "bad_host_token" {
		t.Fatalf("stale claim: %v", ev)
	}
}

func TestLobbyKickAndCloseTexts(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	pilot, _, err := dialLobby(t, srv, resp.ID, "Pilot", "", "")
	if err != nil {
		t.Fatal(err)
	}
	pilot.waitState("joined", func(ev map[string]any) bool { return hasPlayer(ev, "Pilot") })
	if status, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/kick", resp.HostToken, `{"callsign":"Pilot"}`); status != http.StatusOK {
		t.Fatalf("kick: %d %s", status, raw)
	}
	if ev := pilot.next("kicked"); ev["message"] != "The host kicked you from the lobby." {
		t.Fatalf("kicked event = %v", ev)
	}
	// Any other teardown keeps the generic text for every member, host included.
	guest, _, err := dialLobby(t, srv, resp.ID, "Guest", "", "")
	if err != nil {
		t.Fatal(err)
	}
	guest.waitState("joined", func(ev map[string]any) bool { return hasPlayer(ev, "Guest") })
	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	h.m.mu.Unlock()
	h.m.remove(r)
	for name, lc := range map[string]*lobbyConn{"host": host, "guest": guest} {
		if ev := lc.next("closed"); ev["message"] != "The lobby was closed." {
			t.Fatalf("%s closed event = %v", name, ev)
		}
	}
}

func TestLobbyPresenceLines(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	presence := func(lc *lobbyConn, text string) {
		t.Helper()
		ev := lc.waitFor(text, func(ev map[string]any) bool { return ev["type"] == "chat" && ev["text"] == text })
		if ev["cue"] != presenceCue || ev["from"] != "" {
			t.Fatalf("line = %v", ev)
		}
	}
	guest, _, err := dialLobby(t, srv, resp.ID, "MixedCase", "", "")
	if err != nil {
		t.Fatal(err)
	}
	presence(host, "MixedCase joined the lobby.")
	// The joiner sees its own line once, in the history snapshot, never live.
	hist := guest.next("chat_history")["messages"].([]any)
	if last := hist[len(hist)-1].(map[string]any); last["text"] != "MixedCase joined the lobby." || last["cue"] != presenceCue {
		t.Fatalf("history = %v", hist)
	}
	_ = guest.conn.Close(websocket.StatusNormalClosure, "")
	presence(host, "MixedCase left the lobby.")
	kicked, _, err := dialLobby(t, srv, resp.ID, "Pilot", "", "")
	if err != nil {
		t.Fatal(err)
	}
	presence(host, "Pilot joined the lobby.")
	if status, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/kick", resp.HostToken, `{"callsign":"Pilot"}`); status != http.StatusOK {
		t.Fatalf("kick: %d %s", status, raw)
	}
	presence(host, "Pilot left the lobby.")
	kicked.waitClosed()
	// Silent in the live lobby and while the game starts.
	for _, mode := range []string{"live", "starting"} {
		h.m.mu.Lock()
		r := h.m.rooms[resp.ID]
		before := len(r.chatHistory.lines)
		r.lobby.live = mode == "live"
		r.lobby.starting = mode == "starting"
		h.m.presenceLocked(r, &member{name: "Ghost"}, "joined")
		after := len(r.chatHistory.lines)
		r.lobby.live, r.lobby.starting = false, false
		h.m.mu.Unlock()
		if before != after {
			t.Fatalf("%s lobby posted a presence line", mode)
		}
	}
}
