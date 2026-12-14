package rooms

import (
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/dxx-rebirth/dxx-gateway/internal/registry"
)

func teamState(ev map[string]any) map[string]string {
	teams := make(map[string]string)
	for _, row := range players(ev) {
		p := row.(map[string]any)
		team, _ := p["team"].(string)
		teams[p["name"].(string)] = team
	}
	return teams
}

func joinTeamLobby(t *testing.T, srv *httptest.Server, id, name string) *lobbyConn {
	t.Helper()
	lc, _, err := dialLobby(t, srv, id, name, "", "")
	if err != nil {
		t.Fatal(err)
	}
	return lc
}

func expectTeamChat(t *testing.T, lc *lobbyConn, line string) {
	t.Helper()
	ev := lc.waitFor(line, func(ev map[string]any) bool { return ev["type"] == "chat" && ev["text"] == line })
	if ev["cue"] != presenceCue || ev["from"] != "" {
		t.Fatalf("team change chat: %v", ev)
	}
}

func assertTeamListing(t *testing.T, srv *httptest.Server, id string, want *registry.TeamCounts) {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), "GET", srv.URL+"/api/servers", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var msg struct {
		Servers []registry.Server `json:"servers"`
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("servers: HTTP %d", resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(&msg); err != nil {
		t.Fatal(err)
	}
	for _, s := range msg.Servers {
		if s.ID == id {
			if (want == nil) != (s.TeamCounts == nil) || want != nil && *s.TeamCounts != *want {
				t.Fatalf("team counts for %s: got %+v, want %+v", id, s.TeamCounts, want)
			}
			return
		}
	}
	t.Fatalf("room %s is missing from the listing", id)
}

func TestLobbyTeamActions(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	req := lobbyRequest()
	req.Mode, req.MaxPlayers = "team_anarchy", 4
	resp, host := hostedLobby(t, h, srv, req, "Hostie")
	path := "/api/rooms/" + resp.ID
	post := func(action, token, body string, want int) {
		t.Helper()
		if status, _, raw := api(t, srv, "POST", path+action, token, body); status != want {
			t.Fatalf("%s: got %d %s, want %d", action, status, raw, want)
		}
	}
	waitTeams := func(lc *lobbyConn, teams map[string]string, autoBalance any) {
		t.Helper()
		lc.waitState("team assignments", func(ev map[string]any) bool {
			return ev["autoBalance"] == autoBalance && maps.Equal(teamState(ev), teams)
		})
	}
	assertTeamListing(t, srv, resp.ID, &registry.TeamCounts{Blue: 1})
	rook := joinTeamLobby(t, srv, resp.ID, "Rook")
	wing := joinTeamLobby(t, srv, resp.ID, "Wing")
	ace := joinTeamLobby(t, srv, resp.ID, "Ace")
	teams := map[string]string{"Hostie": "blue", "Rook": "red", "Wing": "blue", "Ace": "red"}
	waitTeams(ace, teams, true)
	assertTeamListing(t, srv, resp.ID, &registry.TeamCounts{Blue: 2, Red: 2})

	rook.send(`{"type":"switch_team"}`)
	teams["Rook"] = "blue"
	expectTeamChat(t, host, "Rook joined Blue.")
	waitTeams(host, teams, true)
	assertTeamListing(t, srv, resp.ID, &registry.TeamCounts{Blue: 3, Red: 1})

	move := `{"callsign":"Ace","team":"blue"}`
	for _, token := range []string{"", "bad token"} {
		post("/move-team", token, move, http.StatusForbidden)
		post("/balance-teams", token, "", http.StatusForbidden)
		post("/auto-balance", token, `{"autoBalance":false}`, http.StatusForbidden)
	}
	post("/move-team", resp.HostToken, move, http.StatusForbidden)
	host.send(`{"type":"move_team","callsign":"Ace","team":"blue"}`)
	if ev := host.next("error"); ev["message"] != "players can only switch their own team" {
		t.Fatalf("host move via lobby socket: %v", ev)
	}
	assertTeamListing(t, srv, resp.ID, &registry.TeamCounts{Blue: 3, Red: 1})

	ace.send(`{"type":"switch_team"}`)
	teams["Ace"] = "blue"
	expectTeamChat(t, host, "Ace joined Blue.")
	waitTeams(host, teams, true)

	post("/balance-teams", resp.HostToken, "", http.StatusNoContent)
	teams["Ace"], teams["Wing"] = "red", "red"
	expectTeamChat(t, host, "Teams balanced.")
	waitTeams(host, teams, true)
	post("/auto-balance", resp.HostToken, `{}`, http.StatusBadRequest)
	post("/auto-balance", resp.HostToken, `{"autoBalance":false}`, http.StatusNoContent)
	expectTeamChat(t, host, "Auto-balance disabled.")
	waitTeams(host, teams, false)

	rook.send(`{"type":"switch_team"}`)
	teams["Rook"] = "red"
	waitTeams(rook, teams, false)
	// With Wing away the teams tie. Rook still reclaims Red.
	for _, lc := range []*lobbyConn{wing, rook} {
		if err := lc.conn.Close(websocket.StatusNormalClosure, ""); err != nil {
			t.Fatal(err)
		}
	}
	host.waitState("disconnected", func(ev map[string]any) bool { return len(players(ev)) == 2 })
	delete(teams, "Wing")
	rejoined := joinTeamLobby(t, srv, resp.ID, "Rook")
	waitTeams(rejoined, teams, false)

	setStep(h, 10*time.Second)
	post("/start", resp.HostToken, "", http.StatusAccepted)
	rejoined.waitState("countdown", func(ev map[string]any) bool { return ev["countdown"] == true })
	rejoined.send(`{"type":"switch_team"}`)
	if ev := rejoined.next("error"); ev["message"] != errCountdown.Error() {
		t.Fatalf("switch during countdown: %v", ev)
	}
	post("/move-team", resp.HostToken, move, http.StatusForbidden)
	post("/balance-teams", resp.HostToken, "", http.StatusConflict)
	post("/auto-balance", resp.HostToken, `{"autoBalance":true}`, http.StatusConflict)
	post("/start/cancel", resp.HostToken, "", http.StatusOK)
	waitTeams(rejoined, teams, false)
	post("/auto-balance", resp.HostToken, `{"autoBalance":true}`, http.StatusNoContent)
	expectTeamChat(t, host, "Auto-balance enabled.")
	waitTeams(rejoined, teams, true)
}

func TestLobbyTeamModeChanges(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	rook := joinTeamLobby(t, srv, resp.ID, "Rook")
	path := "/api/rooms/" + resp.ID
	checkMode := func(mode string, autoBalance any, teams map[string]string, counts *registry.TeamCounts) {
		t.Helper()
		if status, _, raw := api(t, srv, "PATCH", path, resp.HostToken, `{"mode":"`+mode+`"}`); status != http.StatusOK {
			t.Fatalf("patch mode: %d %s", status, raw)
		}
		ev := host.waitState(mode, func(ev map[string]any) bool { return ev["mode"] == mode && len(players(ev)) == 2 })
		if ev["autoBalance"] != autoBalance || !maps.Equal(teamState(ev), teams) {
			t.Fatalf("wrong team state for %s: %v", mode, ev)
		}
		assertTeamListing(t, srv, resp.ID, counts)
	}
	want := map[string]string{"Hostie": "blue", "Rook": "red"}
	checkMode("team_anarchy", true, want, &registry.TeamCounts{Blue: 1, Red: 1})
	checkMode("capture_flag", true, want, &registry.TeamCounts{Blue: 1, Red: 1})
	checkMode("anarchy", nil, map[string]string{"Hostie": "", "Rook": ""}, nil)
	rook.send(`{"type":"switch_team"}`)
	if ev := rook.next("error"); !strings.Contains(ev["message"].(string), "not playing a team game") {
		t.Fatalf("non-team switch: %v", ev)
	}
	if status, _, raw := api(t, srv, "POST", path+"/balance-teams", resp.HostToken, ""); status != http.StatusConflict {
		t.Fatalf("non-team balance: %d %s", status, raw)
	}
	checkMode("capture_flag", true, want, &registry.TeamCounts{Blue: 1, Red: 1})
}

type testTeamMove struct {
	Callsign string `json:"slot_or_name"`
	Team     string `json:"team"`
}

func readTeamMoves(t *testing.T, h *harness, id string) []testTeamMove {
	t.Helper()
	f, err := os.Open(filepath.Join(h.work, id, "move_team.jsonl"))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var moves []testTeamMove
	dec := json.NewDecoder(f)
	for {
		var move testTeamMove
		err := dec.Decode(&move)
		if err == io.EOF || err == io.ErrUnexpectedEOF {
			return moves
		}
		if err != nil {
			t.Fatal(err)
		}
		moves = append(moves, move)
	}
}

func waitTeamMoves(t *testing.T, h *harness, id string, want []testTeamMove) {
	t.Helper()
	deadline := time.After(5 * time.Second)
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		got := readTeamMoves(t, h, id)
		if slices.Equal(got, want) {
			return
		}
		if len(got) >= len(want) {
			t.Fatalf("team moves: got %v, want %v", got, want)
		}
		select {
		case <-deadline:
			t.Fatalf("timed out waiting for team moves: got %v, want %v", got, want)
		case <-ticker.C:
		}
	}
}

func TestMatchTeamPlacement(t *testing.T) {
	for _, tc := range []struct {
		name, game, mode string
		autoBalance      bool
	}{
		{"D1 auto-balance on", "d1", "team_anarchy", true},
		{"D2 auto-balance off", "d2", "capture_flag", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, srv := newLobbyHarness(t, Config{D1Retail: true, D2Retail: true})
			req := lobbyRequest()
			req.Game, req.Mode = tc.game, tc.mode
			resp, host := hostedLobby(t, h, srv, req, "Host Pilot")
			rook := joinTeamLobby(t, srv, resp.ID, "Rook")
			rook.waitState("seated", func(ev map[string]any) bool { return len(players(ev)) == 2 })
			if !tc.autoBalance {
				wing := joinTeamLobby(t, srv, resp.ID, "Wing")
				wing.send(`{"type":"switch_team"}`)
				host.waitState("Wing joined Red", func(ev map[string]any) bool { return teamState(ev)["Wing"] == "red" })
				if err := wing.conn.Close(websocket.StatusNormalClosure, ""); err != nil {
					t.Fatal(err)
				}
				host.waitState("Wing disconnected", func(ev map[string]any) bool {
					_, seated := teamState(ev)["Wing"]
					return !seated
				})
				if status, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/auto-balance", resp.HostToken, `{"autoBalance":false}`); status != http.StatusNoContent {
					t.Fatalf("toggle auto-balance: %d %s", status, raw)
				}
			}
			if status, _, raw := startRound(t, h, srv, startPath(resp.ID), resp.HostToken); status != http.StatusAccepted {
				t.Fatalf("start: %d %s", status, raw)
			}
			host.next("starting")
			rook.next("starting")

			fakeWrite(t, h, resp.ID, "fake_state", "starting")
			fakeWrite(t, h, resp.ID, "fail_move_team_once", "")
			fakeWrite(t, h, resp.ID, "scores.json", `[{"slot":1,"name":"rook","state":"waiting","team":"blue"}]`)
			want := []testTeamMove{{"rook", "red"}, {"rook", "red"}}
			waitTeamMoves(t, h, resp.ID, want)
			fakeWrite(t, h, resp.ID, "scores.json", `[
				{"slot":1,"name":"rook","state":"waiting","team":"red"},
				{"slot":2,"name":"host_pilot","state":"waiting","team":"red"}]`)
			want = append(want, testTeamMove{"host_pilot", "blue"})
			waitTeamMoves(t, h, resp.ID, want)

			// Rook returns in a different slot. Host and Rook's lobby
			// assignments apply even with auto-balance disabled.
			fakeWrite(t, h, resp.ID, "fake_state", "playing")
			fakeWrite(t, h, resp.ID, "scores.json", `[
				{"slot":2,"name":"host_pilot","state":"playing","team":"blue"},
				{"slot":3,"name":"rook","state":"playing","team":"blue"}]`)
			want = append(want, testTeamMove{"rook", "red"})
			waitTeamMoves(t, h, resp.ID, want)

			// The newcomer arrives Red, but the teams have one pilot each.
			// With auto-balance enabled the tie is broken in Blue's favor.
			fakeWrite(t, h, resp.ID, "scores.json", `[
				{"slot":2,"name":"host_pilot","state":"playing","team":"blue"},
				{"slot":3,"name":"rook","state":"playing","team":"red"},
				{"slot":4,"name":"late","state":"playing","team":"red"},
				{"slot":5,"name":"left","state":"disconnected","team":"blue"}]`)
			counts := &registry.TeamCounts{Blue: 1, Red: 2}
			if tc.autoBalance {
				want = append(want, testTeamMove{"late", "blue"})
				waitTeamMoves(t, h, resp.ID, want)
				fakeWrite(t, h, resp.ID, "scores.json", `[
					{"slot":2,"name":"host_pilot","state":"playing","team":"blue"},
					{"slot":3,"name":"rook","state":"playing","team":"red"},
					{"slot":4,"name":"late","state":"playing","team":"blue"}]`)
				counts = &registry.TeamCounts{Blue: 2, Red: 1}
			} else {
				// A pilot who left the lobby before Start still has a team.
				fakeWrite(t, h, resp.ID, "scores.json", `[
					{"slot":2,"name":"host_pilot","state":"playing","team":"blue"},
					{"slot":3,"name":"rook","state":"playing","team":"red"},
					{"slot":4,"name":"late","state":"playing","team":"red"},
					{"slot":5,"name":"wing","state":"playing","team":"blue"}]`)
				want = append(want, testTeamMove{"wing", "red"})
				waitTeamMoves(t, h, resp.ID, want)
				fakeWrite(t, h, resp.ID, "scores.json", `[
					{"slot":2,"name":"host_pilot","state":"playing","team":"blue"},
					{"slot":3,"name":"rook","state":"playing","team":"red"},
					{"slot":4,"name":"late","state":"playing","team":"red"},
					{"slot":5,"name":"wing","state":"playing","team":"red"}]`)
				counts.Red++
				// Wait through two polls to give an erroneous move time to arrive.
				time.Sleep(2 * teamPollInterval)
			}
			h.reg.PollOnce(t.Context())
			assertTeamListing(t, srv, resp.ID, counts)
			if got := readTeamMoves(t, h, resp.ID); !slices.Equal(got, want) {
				t.Fatalf("unexpected move: got %v, want %v", got, want)
			}
		})
	}
}
