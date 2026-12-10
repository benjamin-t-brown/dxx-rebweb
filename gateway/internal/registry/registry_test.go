package registry

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/dxx-rebirth/dxx-gateway/internal/joinauth"
	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
)

// fakeRPC answers status/players like dxx-dedicated's admin socket.
func fakeRPC(t *testing.T, status, players string) rpcclient.Endpoint {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				line, err := bufio.NewReader(c).ReadBytes('\n')
				if err != nil {
					return
				}
				var req struct {
					ID     int64  `json:"id"`
					Method string `json:"method"`
				}
				_ = json.Unmarshal(line, &req)
				res := "null"
				switch req.Method {
				case "status":
					res = status
				case "players":
					res = players
				}
				idb, _ := json.Marshal(req.ID)
				_, _ = c.Write([]byte(`{"jsonrpc":"2.0","id":` + string(idb) + `,"result":` + res + "}\n"))
			}()
		}
	}()
	return rpcclient.Endpoint(l.Addr().String())
}

const statusJSON = `{"name":"Test Arena","game":"d2x","protocol":17,"mode":"anarchy","state":"playing","mission":"adak","title":"Adak","level":1,"players":2,"max_players":8,"spectators":3,"max_spectators":8,"udp_port":42424,"uptime_sec":99,"queued_next":null}`
const playersJSON = `[{"slot":1,"name":"Alice","state":"playing","ip":"203.0.113.5","team":null,"muted":false,"admin":false,"kills":3,"deaths":1},{"slot":2,"name":"Bob\u0007","state":"playing","ip":"198.51.100.2","team":"red","muted":false,"admin":false,"kills":0,"deaths":2}]`

func getServers(t *testing.T, h http.Handler) []Server {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/api/servers", nil))
	if rec.Code != 200 || rec.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("status %d", rec.Code)
	}
	var out struct {
		Servers []Server `json:"servers"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out.Servers
}

func TestPollAndServe(t *testing.T) {
	ep := fakeRPC(t, statusJSON, playersJSON)
	r := New(Options{
		Servers:      []ServerConfig{{ID: "d2-1", Shareware: true, RPC: ep}, {ID: "dead", Game: "d1x", Name: "Dead", RPC: "127.0.0.1:1"}},
		PublicWSBase: "wss://play.example.com/",
		MissionSHA: func(slug string) (string, bool) {
			return strings.Repeat("ab", 32), slug == "adak"
		},
	})
	r.PollOnce(context.Background())
	mux := http.NewServeMux()
	r.Register(mux)
	list := getServers(t, mux)
	if len(list) != 2 {
		t.Fatalf("want 2 servers, got %d", len(list))
	}
	s := list[0]
	if !s.Online || s.Game != "d2x" || s.Mode != "anarchy" || s.Mission != "adak" || s.MissionTitle != "Adak" ||
		s.Players != 2 || s.MaxPlayers != 8 || !s.Shareware || s.Name != "Test Arena" ||
		s.WSURL != "wss://play.example.com/ws/game/d2-1" || s.MissionSHA256 != strings.Repeat("ab", 32) || s.Source != "poll" {
		t.Fatalf("bad server: %+v", s)
	}
	if len(s.PlayerList) != 2 || s.PlayerList[0].Name != "Alice" || s.PlayerList[0].Kills != 3 || s.PlayerList[1].Team != "red" || s.PlayerList[1].Name != "Bob" {
		t.Fatalf("bad players: %+v", s.PlayerList)
	}
	if d := list[1]; d.Online || d.ID != "dead" || d.Game != "d1x" || len(d.PlayerList) != 0 {
		t.Fatalf("offline server wrong: %+v", d)
	}
	// The player IP must never leak.
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/servers", nil))
	if strings.Contains(rec.Body.String(), "203.0.113.5") || strings.Contains(rec.Body.String(), `"ip"`) {
		t.Fatal("player ip leaked")
	}
}

func TestRoomMarkerInPublicListings(t *testing.T) {
	ep := fakeRPC(t, statusJSON, playersJSON)
	r := New(Options{Servers: []ServerConfig{{ID: "configured", RPC: ep}}})
	r.PollOnce(t.Context())
	mux := http.NewServeMux()
	r.Register(mux)

	assertDetail := func(id, state string, wantRoom bool) {
		t.Helper()
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/servers/"+id, nil))
		var listing struct {
			State string `json:"state"`
			Room  *bool  `json:"room"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &listing); err != nil || rec.Code != http.StatusOK {
			t.Fatalf("GET server %s: %d %s (%v)", id, rec.Code, rec.Body, err)
		}
		if listing.State != state || wantRoom && (listing.Room == nil || !*listing.Room) || !wantRoom && listing.Room != nil {
			t.Fatalf("GET server %s, want state %q and room=%t (omitted for false): %s", id, state, wantRoom, rec.Body)
		}
	}

	for _, unlisted := range []bool{false, true} {
		id := "visible"
		if unlisted {
			id = "invite-only"
		}
		s := Server{ID: id, Unlisted: unlisted}
		assertListing := func(state string) {
			t.Helper()
			assertDetail(id, state, true)
			found := false
			for _, entry := range getServers(t, mux) {
				if entry.ID == id {
					found = true
					if !entry.Room || entry.State != state {
						t.Fatalf("bad room entry in server list: %+v", entry)
					}
				}
				if entry.ID == "configured" && entry.Room {
					t.Fatal("static server marked as a room")
				}
			}
			if found == unlisted {
				t.Fatalf("room %s appeared in public list: %t (unlisted=%t)", id, found, unlisted)
			}
		}
		if err := r.SetLobby(s); err != nil {
			t.Fatal(err)
		}
		assertListing("lobby")
		if err := r.AddServer(ServerConfig{ID: id, RPC: ep, Room: true, Unlisted: unlisted}); err != nil {
			t.Fatal(err)
		}
		r.RemoveLobby(id)
		assertListing("playing")
		if err := r.SetPostGame(s); err != nil {
			t.Fatal(err)
		}
		assertListing("postgame")
	}
	assertDetail("configured", "playing", false)
}

// The dedicated server's status carries its live rules, so a server.json value
// or a Web Admin set_rules change is reflected in GET /api/servers instead of
// the static configuration.
func TestStatusAllowJoinInProgressOverridesConfig(t *testing.T) {
	allow := true
	status := `{"name":"Rules","game":"d2x","mode":"anarchy","state":"playing","mission":"adak","title":"Adak","level":1,"players":2,"max_players":8,"uptime_sec":1,"allow_join_in_progress":false}`
	ep := fakeRPC(t, status, playersJSON)
	r := New(Options{Servers: []ServerConfig{{ID: "d2-rules", Game: "d2x", RPC: ep, AllowJoinInProgress: &allow}}})
	r.PollOnce(context.Background())
	mux := http.NewServeMux()
	r.Register(mux)
	list := getServers(t, mux)
	if len(list) != 1 || list[0].AllowJoinInProgress {
		t.Fatalf("status allow_join_in_progress did not override the config: %+v", list)
	}
}

func TestPing(t *testing.T) {
	r := New(Options{})
	mux := http.NewServeMux()
	r.Register(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/ping", nil))
	var v struct {
		Pong bool  `json:"pong"`
		T    int64 `json:"t"`
	}
	if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &v) != nil || !v.Pong || v.T == 0 || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("bad ping: %d %s", rec.Code, rec.Body)
	}
}

func hbBody(id string) string {
	return `{"id":"` + id + `","name":"Remote","game":"d1x","mode":"coop","mission":"holesky1","mission_title":"Hole","level":2,"players":1,"max_players":4,"player_list":[{"slot":1,"name":"Zed","kills":1,"deaths":0,"ping_ms":42}],"shareware":false,"ws_url":"wss://other.example.com/ws/game/x"}`
}

func post(h http.Handler, token, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/api/heartbeat", strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestHeartbeat(t *testing.T) {
	var clock atomic.Int64
	clock.Store(1000)
	now := func() time.Time { return time.Unix(clock.Load(), 0) }
	r := New(Options{HeartbeatToken: "s3cret", HeartbeatTTL: 30 * time.Second, Now: now, Servers: []ServerConfig{{ID: "static1", RPC: "127.0.0.1:1"}}})
	mux := http.NewServeMux()
	r.Register(mux)

	if c := post(mux, "", hbBody("remote1")).Code; c != 401 {
		t.Fatalf("no token: %d", c)
	}
	if c := post(mux, "wrong", hbBody("remote1")).Code; c != 401 {
		t.Fatalf("wrong token: %d", c)
	}
	if c := post(mux, "s3cret", hbBody("static1")).Code; c != 409 {
		t.Fatalf("static id collision: %d", c)
	}
	for _, bad := range []string{
		hbBody("Bad ID"),
		strings.Replace(hbBody("ok"), `"d1x"`, `"d3x"`, 1),
		strings.Replace(hbBody("ok"), `wss://other.example.com/ws/game/x`, `javascript:alert(1)`, 1),
		strings.Replace(hbBody("ok"), `"level":2`, `"level":2,"evil":1`, 1),
		"{not json",
		`{"mission_sha256":"zz"}`,
	} {
		if c := post(mux, "s3cret", bad).Code; c != 400 {
			t.Errorf("bad heartbeat accepted (%d): %s", c, bad)
		}
	}
	if c := post(mux, "s3cret", hbBody("remote1")).Code; c != 204 {
		t.Fatalf("good heartbeat: %d", c)
	}
	list := getServers(t, mux)
	var found *Server
	for i := range list {
		if list[i].ID == "remote1" {
			found = &list[i]
		}
	}
	if found == nil || found.Source != "heartbeat" || found.Mode != "coop" || len(found.PlayerList) != 1 || *found.PlayerList[0].PingMS != 42 {
		t.Fatalf("heartbeat server missing/wrong: %+v", list)
	}
	clock.Store(1031) // past TTL
	for _, s := range getServers(t, mux) {
		if s.ID == "remote1" {
			t.Fatal("expired heartbeat server still listed")
		}
	}
}

// Older dedicated servers still send spectator counts in a heartbeat.  The
// heartbeat is accepted, and the public list no longer carries the fields.
func TestHeartbeatSpectatorFieldsAcceptedButNotListed(t *testing.T) {
	r := New(Options{HeartbeatToken: "s3cret", HeartbeatTTL: 30 * time.Second, Now: time.Now})
	mux := http.NewServeMux()
	r.Register(mux)
	legacy := strings.Replace(hbBody("legacy1"), `"level":2`, `"level":2,"spectators":3,"max_spectators":8`, 1)
	if c := post(mux, "s3cret", legacy).Code; c != 204 {
		t.Fatalf("heartbeat with spectator fields refused: %d", c)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/servers", nil))
	var raw struct {
		Servers []map[string]json.RawMessage `json:"servers"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	for _, s := range raw.Servers {
		if string(s["id"]) != `"legacy1"` {
			continue
		}
		for _, key := range []string{"spectators", "max_spectators"} {
			if _, ok := s[key]; ok {
				t.Fatalf("public server JSON still exposes %q: %s", key, rec.Body.String())
			}
		}
		return
	}
	t.Fatal("heartbeat server with spectator fields not listed")
}

func TestHeartbeatDisabledWithoutToken(t *testing.T) {
	r := New(Options{})
	mux := http.NewServeMux()
	r.Register(mux)
	if c := post(mux, "", hbBody("a")).Code; c != 401 {
		t.Fatalf("got %d", c)
	}
	if c := post(mux, "anything", hbBody("a")).Code; c != 401 {
		t.Fatalf("got %d", c)
	}
}

func TestHeartbeatLimits(t *testing.T) {
	r := New(Options{HeartbeatToken: "t"})
	mux := http.NewServeMux()
	r.Register(mux)
	for i := 0; i < maxHeartbeatServers; i++ {
		id := "s" + strings.Repeat("a", i%5) + string(rune('a'+i/5)) + string(rune('a'+i%26))
		if c := post(mux, "t", hbBody(id)).Code; c != 204 {
			t.Fatalf("heartbeat %d (%s): %d", i, id, c)
		}
	}
	if c := post(mux, "t", hbBody("overflow-server")).Code; c != 503 {
		t.Fatalf("overflow: %d", c)
	}
	if c := post(mux, "t", strings.Repeat("x", 20<<10)).Code; c != 400 {
		t.Fatalf("oversize body: %d", c)
	}
}

// A staging lobby is listed as state "lobby" with no poll behind it, carries
// its password requirement, and is forgotten with its password when removed.
func TestStagingLobbyListedUntilRemoved(t *testing.T) {
	auth := joinauth.New(joinauth.Options{})
	reg := New(Options{PollInterval: time.Hour, Auth: auth, PublicWSBase: "wss://play.test"})
	if err := auth.SetPassword("room-lobby1", "sesame"); err != nil {
		t.Fatal(err)
	}
	lobby := Server{ID: "room-lobby1", Name: "Lobby", Game: "d1x", Mode: "anarchy", Players: 1, MaxPlayers: 4,
		PlayerList: []Player{{Slot: 1, Name: "Pilot"}}, WSURL: "wss://play.test/ws/lobby/room-lobby1", Online: true}
	if err := reg.SetLobby(lobby); err != nil {
		t.Fatal(err)
	}
	h := http.NewServeMux()
	reg.Register(h)
	list := getServers(t, h)
	if len(list) != 1 || list[0].State != "lobby" || !list[0].Online || !list[0].PasswordRequired || list[0].Players != 1 {
		t.Fatalf("lobby listing: %+v", list)
	}
	if list[0].WSURL != "wss://play.test/ws/lobby/room-lobby1" || list[0].PlayerList[0].Name != "Pilot" {
		t.Fatalf("lobby details: %+v", list[0])
	}

	// The auth endpoint serves a lobby's join password like a server's.
	req := httptest.NewRequest("POST", "/api/servers/room-lobby1/auth", strings.NewReader(`{"password":"sesame"}`))
	got := httptest.NewRecorder()
	h.ServeHTTP(got, req)
	if got.Code != http.StatusOK || !strings.Contains(got.Body.String(), `"token"`) {
		t.Fatalf("lobby auth: %d %s", got.Code, got.Body)
	}

	if err := reg.SetLobby(Server{ID: "Not An Id"}); err == nil || !strings.Contains(err.Error(), "bad") {
		t.Fatalf("malformed lobby id accepted: %v", err)
	}
	reg.RemoveLobby("room-lobby1")
	if list := getServers(t, h); len(list) != 0 {
		t.Fatalf("removed lobby still listed: %+v", list)
	}
	if auth.Required("room-lobby1") {
		t.Fatal("removed lobby kept its join password")
	}
	reg.RemoveLobby("room-lobby1") // an unknown id is a no-op
}

// A heartbeat cannot claim a staging lobby's id, and a lobby cannot take a configured server's.
func TestLobbyIDsAreNotShared(t *testing.T) {
	reg := New(Options{PollInterval: time.Hour, HeartbeatToken: "beat",
		Servers: []ServerConfig{{ID: "d2-1", Game: "d2x", Name: "Static"}}})
	if err := reg.SetLobby(Server{ID: "d2-1"}); err == nil {
		t.Fatal("a lobby took a configured server's id")
	}
	if err := reg.SetLobby(Server{ID: "room-x1"}); err != nil {
		t.Fatal(err)
	}
	h := http.NewServeMux()
	reg.Register(h)
	if rec := post(h, "beat", hbBody("room-x1")); rec.Code != http.StatusConflict {
		t.Fatalf("heartbeat on a lobby id: %d", rec.Code)
	}
}
