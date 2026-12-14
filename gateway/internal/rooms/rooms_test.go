package rooms

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/dxx-rebirth/dxx-gateway/internal/bridge"
	"github.com/dxx-rebirth/dxx-gateway/internal/joinauth"
	"github.com/dxx-rebirth/dxx-gateway/internal/missions"
	"github.com/dxx-rebirth/dxx-gateway/internal/registry"
)

// fakeMarker as the first argument makes the test binary act as a dedicated
// server: it answers status/players on the admin_rpc_port of its -server-config.
// The second argument is the mode ("serve" or "silent", which never answers).
const fakeMarker = "-rooms-fake-server"

func TestMain(m *testing.M) {
	if len(os.Args) > 2 && os.Args[1] == fakeMarker {
		fakeServer(os.Args[2], os.Args[3:])
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// fakeServer plays a dxx-dedicated well enough for the room manager.
func fakeServer(mode string, args []string) {
	if mode == "incompatible" {
		// The engine's refusal for a mission the shareware data cannot run.
		fmt.Println("Dedicated server: No compatible levels in mission_pool")
		os.Exit(1)
	}
	cfgPath := flagValue(args, "-server-config")
	dir := filepath.Dir(cfgPath)
	_ = os.WriteFile(filepath.Join(dir, "args.txt"), []byte(strings.Join(args, "\n")), 0o600)
	if mode == "silent" {
		select {}
	}
	var sc struct {
		RPCPort             int      `json:"admin_rpc_port"`
		GameName            string   `json:"game_name"`
		Mode                string   `json:"mode"`
		MaxPlayers          int      `json:"max_players"`
		Missions            []string `json:"mission_pool"`
		AllowJoinInProgress *bool    `json:"allow_join_in_progress"`
	}
	b, err := os.ReadFile(cfgPath)
	if err != nil || json.Unmarshal(b, &sc) != nil {
		os.Exit(3)
	}
	l, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", sc.RPCPort))
	if err != nil {
		os.Exit(4)
	}
	// A single-session engine exits when its match ends; a test ends the match
	// by dropping an exit_now file (after writing state/final.json).
	go func() {
		for {
			if _, err := os.Stat(filepath.Join(dir, "exit_now")); err == nil {
				_ = os.Remove(filepath.Join(dir, "exit_now"))
				if _, err := os.Stat(filepath.Join(dir, "exit_fail")); err == nil {
					os.Exit(3)
				}
				os.Exit(0)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()
	for {
		c, err := l.Accept()
		if err != nil {
			os.Exit(0)
		}
		go fakeConn(c, dir, sc.GameName, sc.Mode, sc.MaxPlayers, sc.Missions, sc.AllowJoinInProgress)
	}
}

func flagValue(args []string, flag string) string {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == flag {
			return args[i+1]
		}
	}
	return ""
}

func fakeConn(c net.Conn, dir, name, mode string, maxPlayers int, missions []string, configuredAllow *bool) {
	defer c.Close()
	line, err := bufio.NewReader(c).ReadBytes('\n')
	if err != nil {
		return
	}
	var req struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params struct {
			Since      json.Number `json:"since"`
			Callsign   string      `json:"callsign"`
			Text       string      `json:"text"`
			SlotOrName any         `json:"slot_or_name"`
			Team       string      `json:"team"`
		} `json:"params"`
	}
	_ = json.Unmarshal(line, &req)
	players := 0
	if b, err := os.ReadFile(filepath.Join(dir, "players")); err == nil {
		players, _ = strconv.Atoi(strings.TrimSpace(string(b)))
	}
	occupancyPlayers := players
	if b, err := os.ReadFile(filepath.Join(dir, "occupancy_players")); err == nil {
		occupancyPlayers, _ = strconv.Atoi(strings.TrimSpace(string(b)))
	}
	everOccupied := false
	if b, err := os.ReadFile(filepath.Join(dir, "ever_occupied")); err == nil {
		everOccupied = strings.TrimSpace(string(b)) == "true"
	}
	roundOccupied := false
	if b, err := os.ReadFile(filepath.Join(dir, "round_occupied")); err == nil {
		roundOccupied = strings.TrimSpace(string(b)) == "true"
	}
	res := "null"
	switch req.Method {
	case "status":
		mission := ""
		if len(missions) > 0 {
			mission = missions[0]
		}
		state := "waiting_for_players"
		if b, err := os.ReadFile(filepath.Join(dir, "fake_state")); err == nil {
			state = strings.TrimSpace(string(b))
		}
		st := map[string]any{"name": name, "game": "d1x", "mode": mode, "state": state,
			"mission": mission, "title": mission, "level": 1, "players": players, "occupancy_players": occupancyPlayers, "ever_occupied": everOccupied, "round_occupied": roundOccupied, "max_players": maxPlayers}
		for _, field := range []string{"held_players", "expected_players"} {
			if b, err := os.ReadFile(filepath.Join(dir, field)); err == nil {
				st[field], _ = strconv.Atoi(strings.TrimSpace(string(b)))
			}
		}
		if configuredAllow != nil {
			st["allow_join_in_progress"] = *configuredAllow
		}
		if b, err := os.ReadFile(filepath.Join(dir, "allow_join_in_progress")); err == nil {
			// Simulate a live Web Admin set_rules change.
			st["allow_join_in_progress"] = strings.TrimSpace(string(b)) == "true"
		}
		b, _ := json.Marshal(st)
		res = string(b)
	case "switch_map":
		// Record the request so the test can assert what the gateway forwarded.
		_ = os.WriteFile(filepath.Join(dir, "switch_map.json"), line, 0o600)
		// The engine starts the round with a clear per-round occupancy latch.
		_ = os.Remove(filepath.Join(dir, "round_occupied"))
		res = `{"slug":"switched","level":1}`
	case "players":
		if b, err := os.ReadFile(filepath.Join(dir, "scores.json")); err == nil {
			line, err := json.Marshal(json.RawMessage(b))
			if err != nil {
				return
			}
			res = string(line)
			break
		}
		list := make([]map[string]any, 0, players)
		for i := 0; i < players; i++ {
			list = append(list, map[string]any{"slot": i + 1, "name": "pilot", "state": "playing", "kills": 0, "deaths": 0})
		}
		b, _ := json.Marshal(list)
		res = string(b)
	case "move_team":
		body, _ := json.Marshal(map[string]any{"slot_or_name": req.Params.SlotOrName, "team": req.Params.Team})
		if f, err := os.OpenFile(filepath.Join(dir, "move_team.jsonl"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
			_, _ = f.Write(append(body, '\n'))
			_ = f.Close()
		}
		if os.Remove(filepath.Join(dir, "fail_move_team_once")) == nil {
			_, _ = c.Write([]byte(`{"jsonrpc":"2.0","id":` + string(req.ID) + `,"error":{"code":-32000,"message":"not ready"}}` + "\n"))
			return
		}
		res = `{"ok":true}`
	case "chat_feed":
		var feed struct {
			Seq      int64 `json:"seq"`
			Messages []any `json:"messages"`
		}
		if raw, err := os.ReadFile(filepath.Join(dir, "chat.json")); err == nil {
			_ = json.Unmarshal(raw, &feed)
		}
		if feed.Messages == nil {
			feed.Messages = []any{}
		}
		var since int64
		if n, err := req.Params.Since.Int64(); err == nil {
			since = n
		}
		kept := []any{}
		for _, m := range feed.Messages {
			row, _ := m.(map[string]any)
			seq, _ := row["seq"].(float64)
			if int64(seq) > since {
				kept = append(kept, row)
			}
		}
		b, _ := json.Marshal(map[string]any{"seq": feed.Seq, "messages": kept})
		res = string(b)
	case "lobby_say":
		// HUD notices have their own output, separate from the pilot chat feed.
		// Append so a second forward of the same line is visible to tests.
		body, _ := json.Marshal(map[string]any{"callsign": req.Params.Callsign, "text": req.Params.Text})
		if f, err := os.OpenFile(filepath.Join(dir, "lobby_say.json"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
			_, _ = f.Write(append(body, '\n'))
			_ = f.Close()
		}
		res = `{"ok":true}`
	}
	if req.Method == "status" {
		// Simulate a sibling room whose RPC is unhealthy, or a status call that
		// has sampled the server but not yet delivered the answer.  The caller's
		// per-room deadline should not delay other rooms' cleanup.  The sample
		// above is already taken; the answer is held until the file is removed.
		stall := filepath.Join(dir, "stall_status")
		for i := 0; i < 250; i++ {
			if _, err := os.Stat(stall); err != nil {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	_, _ = c.Write([]byte(`{"jsonrpc":"2.0","id":` + string(req.ID) + `,"result":` + res + "}\n"))
}

// fakeCommand runs this test binary as the dedicated server.
func fakeCommand(mode string) func(name string, args ...string) *exec.Cmd {
	return func(name string, args ...string) *exec.Cmd {
		return exec.Command(os.Args[0], append([]string{fakeMarker, mode, name}, args...)...)
	}
}

type harness struct {
	t    *testing.T
	m    *Manager
	reg  *registry.Registry
	br   *bridge.Bridge
	auth *joinauth.Store
	work string
}

func testMissions() []*missions.Mission {
	return []*missions.Mission{
		{Slug: "adak", Title: "Adak", Game: "d2", LevelCount: 4},
		{Slug: "holesky1", Title: "Holesky", Game: "d1", LevelCount: 1},
		{Slug: "d1sw", Title: "D1 Shareware Map", Game: "d1", LevelCount: 1, SharewareCompatible: true},
		{Slug: "d2sw", Title: "D2 Shareware Map", Game: "d2", LevelCount: 1, SharewareCompatible: true},
	}
}

// newHarness builds a manager whose games run the test binary, with shareware
// data unless cfg says retail.
func newHarness(t *testing.T, cfg Config, mut func(*Deps)) *harness {
	t.Helper()
	work := t.TempDir()
	data := t.TempDir()
	bin := os.Args[0]
	cfg.Enabled = true
	cfg.WorkDir = work
	cfg.D1XBin, cfg.D2XBin = bin, bin
	cfg.D1DataDir, cfg.D2DataDir = data, data
	auth := joinauth.New(joinauth.Options{})
	deps := Deps{
		Auth: auth, Missions: testMissions,
		PublicWSBase: "wss://play.example.test", Command: fakeCommand("serve"),
		ReapEvery: 20 * time.Millisecond, ReadyTimeout: 5 * time.Second,
		CountdownStep: 5 * time.Millisecond, HostGrace: 100 * time.Millisecond,
	}
	if mut != nil {
		mut(&deps)
	}
	reg := registry.New(registry.Options{PollInterval: time.Hour, Auth: auth, Login: deps.Login, Bans: deps.Bans})
	var m *Manager
	/* The game socket gate is wired as cmd/dxx-gateway wires it, so a route
	 * test exercises the production admission path. */
	br := bridge.New(bridge.Config{AllowedOrigins: []string{"*"}, AllowEmptyOrigin: true,
		AdmitJoin: func(id string, _ *http.Request, ip netip.Addr, sid, account string) error {
			return m.AdmitJoin(id, Requester{IP: ip.String(), Session: sid, Account: account})
		}}, nil)
	deps.Registry, deps.Bridge = reg, br
	var err error
	m, err = New(cfg, deps)
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{t: t, m: m, reg: reg, br: br, auth: auth, work: work}
	t.Cleanup(m.Close)
	return h
}

func sampleRequest() Request {
	return Request{Game: "d2", Name: "Lab Arena", Mode: "anarchy", MaxPlayers: 4, KillGoal: 15, TimeLimit: 10}
}

func requireStatus(t *testing.T, err error, status int) {
	t.Helper()
	var e *Error
	if !errors.As(err, &e) || e.Status != status {
		t.Fatalf("want HTTP %d, got %v", status, err)
	}
}

func TestCreateStartsRegistersAndIssuesToken(t *testing.T) {
	h := newHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4, D2Retail: true}, nil)
	req := sampleRequest()
	req.Name = "  Lab Arena  "
	req.Mode = "coop"
	req.Mission = "adak"
	req.KillGoal = 15
	req.TimeLimit = 10
	req.Password = "sesame"
	resp, err := h.m.Create(t.Context(), "198.51.100.1", req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Game != "d2x" || resp.Name != "Lab Arena" || !resp.PasswordRequired || resp.Token == "" {
		t.Fatalf("bad response: %+v", resp)
	}
	if want := "wss://play.example.test/ws/game/" + resp.ID; resp.WSURL != want {
		t.Fatalf("ws_url %q, want %q", resp.WSURL, want)
	}

	var listed registry.Server
	for _, s := range h.reg.Servers() {
		if s.ID == resp.ID {
			listed = s
		}
	}
	if !listed.Online || listed.Name != "Lab Arena" || !listed.PasswordRequired || listed.Mission != "adak" {
		t.Fatalf("room not live in the browser: %+v", listed)
	}
	if !h.auth.Consume(resp.ID, resp.Token) {
		t.Fatal("creator token not accepted by the bridge")
	}
	if h.auth.Consume(resp.ID, resp.Token) {
		t.Fatal("creator token replayed")
	}

	dir := filepath.Join(h.work, resp.ID)
	raw, err := os.ReadFile(filepath.Join(dir, "server.json"))
	if err != nil {
		t.Fatal(err)
	}
	var sc map[string]any
	if err := json.Unmarshal(raw, &sc); err != nil {
		t.Fatal(err)
	}
	checks := map[string]any{"game_name": "Lab Arena", "mode": "cooperative", "data_mode": "retail",
		"max_players": 4.0, "kill_goal": 15.0, "playtime_seconds": 600.0, "start_level": 1.0,
		"visibility": "private", "prune_disconnected_players": false, "reconnect_grace_seconds": 45.0}
	for k, want := range checks {
		if sc[k] != want {
			t.Errorf("server.json %s = %v, want %v", k, sc[k], want)
		}
	}
	if pool, _ := sc["mission_pool"].([]any); len(pool) != 1 || pool[0] != "adak" {
		t.Errorf("mission_pool = %v", sc["mission_pool"])
	}
	if _, has := sc["admin_password"]; !has {
		t.Error("server.json has no admin password")
	}
	args, _ := os.ReadFile(filepath.Join(dir, "args.txt"))
	if !strings.Contains(string(args), "-server-config\n"+filepath.Join(dir, "server.json")) || !strings.Contains(string(args), "-hogdir") {
		t.Errorf("unexpected argv: %q", args)
	}

	h.m.Close()
	for _, s := range h.reg.Servers() {
		t.Fatalf("room %s still listed after shutdown", s.ID)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("room files survived shutdown")
	}
}

func TestOpenRoomHasNoToken(t *testing.T) {
	h := newHarness(t, Config{}, nil)
	resp, err := h.m.Create(t.Context(), "198.51.100.2", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	if resp.PasswordRequired || resp.Token != "" {
		t.Fatalf("open room issued a token: %+v", resp)
	}
}

func TestValidationRejectsBadParameters(t *testing.T) {
	h := newHarness(t, Config{}, nil)
	base := sampleRequest()
	cases := map[string]func(*Request){
		"unknown game":        func(r *Request) { r.Game = "d3" },
		"short name":          func(r *Request) { r.Name = "a" },
		"control character":   func(r *Request) { r.Name = "bad\x01name" },
		"long name":           func(r *Request) { r.Name = strings.Repeat("n", 33) },
		"unknown mode":        func(r *Request) { r.Mode = "chaos" },
		"d1 capture flag":     func(r *Request) { r.Game = "d1"; r.Mode = "capture_flag" },
		"d1 hoard":            func(r *Request) { r.Game = "d1"; r.Mode = "hoard" },
		"too few players":     func(r *Request) { r.MaxPlayers = 1 },
		"too many players":    func(r *Request) { r.MaxPlayers = 9 },
		"negative kill goal":  func(r *Request) { r.KillGoal = -1 },
		"kill goal too big":   func(r *Request) { r.KillGoal = 101 },
		"time limit too big":  func(r *Request) { r.TimeLimit = 61 },
		"long password":       func(r *Request) { r.Password = strings.Repeat("p", 65) },
		"control in password": func(r *Request) { r.Password = "a\nb" },
		"traversal mission":   func(r *Request) { r.Mission = "../../etc/passwd" },
		"unknown mission":     func(r *Request) { r.Mission = "nope" },
		"wrong game mission":  func(r *Request) { r.Game = "d1"; r.Mode = "anarchy"; r.Mission = "adak" },
	}
	for name, mut := range cases {
		r := base
		mut(&r)
		if _, err := h.m.validate(r); err == nil {
			t.Errorf("%s: accepted %+v", name, r)
		}
	}
	if _, err := h.m.validate(base); err != nil {
		t.Fatalf("valid request refused: %v", err)
	}
	r := base
	r.Name, r.Password = "  ok ", ""
	if v, err := h.m.validate(r); err != nil || v.name != "ok" {
		t.Fatalf("trimmed name: %+v %v", v, err)
	}
	if n := len(h.reg.Servers()); n != 0 {
		t.Fatalf("validation started %d rooms", n)
	}
}

func TestDisabledGamesRefused(t *testing.T) {
	h := newHarness(t, Config{}, func(d *Deps) {})
	h.m.games = map[string]game{"d1": h.m.games["d1"]}
	r := sampleRequest()
	if _, err := h.m.validate(r); err == nil {
		t.Fatal("d2 accepted although it is not enabled")
	}
}

func TestOptionsDescribeModesAndMissions(t *testing.T) {
	h := newHarness(t, Config{}, nil)
	opts := h.m.Options()
	d1, d2 := opts["d1"], opts["d2"]
	if strings.Join(d1.Modes, ",") != "anarchy,team_anarchy,coop" {
		t.Fatalf("d1 modes %v", d1.Modes)
	}
	if strings.Join(d2.Modes, ",") != "anarchy,team_anarchy,capture_flag,coop,hoard" {
		t.Fatalf("d2 modes %v", d2.Modes)
	}
	if len(d1.Missions) != 1 || d1.Missions[0].Slug != "d1sw" || len(d2.Missions) != 1 || d2.Missions[0].Slug != "d2sw" {
		t.Fatalf("shareware compatible missions not offered: d1=%v d2=%v", d1.Missions, d2.Missions)
	}
	if _, err := h.m.validate(func() Request { r := sampleRequest(); r.Mission = "adak"; return r }()); err == nil {
		t.Fatal("shareware game accepted a retail-only community mission")
	}

	retail := newHarness(t, Config{D1Retail: true, D2Retail: true}, nil).m.Options()
	if len(retail["d1"].Missions) != 2 || retail["d1"].Missions[1].Slug != "holesky1" || len(retail["d2"].Missions) != 2 || retail["d2"].Missions[0].Slug != "adak" {
		t.Fatalf("retail missions d1=%v d2=%v", retail["d1"].Missions, retail["d2"].Missions)
	}
}

func TestOptionsReportBuiltInAndMissionLevels(t *testing.T) {
	cases := []struct {
		cfg    Config
		game   string
		want   string
		levels int
	}{
		{Config{}, "d1", "Built-in Campaign", 7},
		{Config{D1Retail: true}, "d1", "Built-in Campaign", 27},
		{Config{}, "d2", "Built-in Campaign", 3},
		{Config{D2Retail: true}, "d2", "Built-in Campaign", 24},
	}
	for _, tc := range cases {
		g := newHarness(t, tc.cfg, nil).m.Options()[tc.game]
		if g.DefaultMission != tc.want || g.DefaultLevels != tc.levels {
			t.Errorf("%s retail=%v: default %q/%d, want %q/%d", tc.game, tc.cfg.D1Retail || tc.cfg.D2Retail, g.DefaultMission, g.DefaultLevels, tc.want, tc.levels)
		}
	}
	retail := newHarness(t, Config{D2Retail: true}, nil).m.Options()["d2"]
	if len(retail.Missions) != 2 || retail.Missions[0].Slug != "adak" || retail.Missions[0].Levels != 4 {
		t.Fatalf("adak levels missing: %+v", retail.Missions)
	}
}

func TestLevelValidatedAgainstMissionAndBuiltIn(t *testing.T) {
	retail := newHarness(t, Config{D2Retail: true}, nil)
	shareware := newHarness(t, Config{}, nil)
	adak := sampleRequest()
	adak.Mission = "adak"
	withLevel := func(r Request, n int) Request { r.Level = &n; return r }
	cases := []struct {
		name string
		h    *harness
		req  Request
		want int // starting level, or 0 when refused
	}{
		{"mission default level", retail, adak, 1},
		{"mission explicit first", retail, withLevel(adak, 1), 1},
		{"mission last level", retail, withLevel(adak, 4), 4},
		{"mission past last level", retail, withLevel(adak, 5), 0},
		{"mission negative level", retail, withLevel(adak, -1), 0},
		{"mission zero level", retail, withLevel(adak, 0), 0},
		{"built-in default level", retail, sampleRequest(), 1},
		{"built-in last level", retail, withLevel(sampleRequest(), 24), 24},
		{"built-in past last level", retail, withLevel(sampleRequest(), 25), 0},
		{"shareware built-in last level", shareware, withLevel(sampleRequest(), 3), 3},
		{"shareware built-in past last level", shareware, withLevel(sampleRequest(), 4), 0},
	}
	for _, tc := range cases {
		v, err := tc.h.m.validate(tc.req)
		if tc.want == 0 {
			requireStatus(t, err, http.StatusBadRequest)
			continue
		}
		if err != nil || v.level != tc.want {
			t.Errorf("%s: level %d err %v, want %d", tc.name, v.level, err, tc.want)
		}
	}
}

func TestStartLevelWrittenToServerJSON(t *testing.T) {
	h := newHarness(t, Config{D2Retail: true}, nil)
	req := sampleRequest()
	req.Mission = "adak"
	level := 3
	req.Level = &level
	resp, err := h.m.Create(t.Context(), "198.51.100.13", req)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(h.work, resp.ID, "server.json"))
	if err != nil {
		t.Fatal(err)
	}
	var sc struct {
		StartLevel  int      `json:"start_level"`
		MissionPool []string `json:"mission_pool"`
	}
	if err := json.Unmarshal(raw, &sc); err != nil {
		t.Fatal(err)
	}
	if sc.StartLevel != 3 || len(sc.MissionPool) != 1 || sc.MissionPool[0] != "adak" {
		t.Fatalf("server.json start_level %d pool %v", sc.StartLevel, sc.MissionPool)
	}
}

// A gateway-spawned room must record into the gateway's shared, indexed replay
// directory with gateway-wide retention, not into its disposable work dir.
func TestRoomServerJSONCarriesReplaySettings(t *testing.T) {
	replayDir := filepath.Join(t.TempDir(), "replays")
	h := newHarness(t, Config{ReplayDir: replayDir, MaxReplays: 7, MaxReplayMB: 128, MaxReplayFileMB: 16}, nil)
	resp, err := h.m.Create(t.Context(), "198.51.100.15", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(h.work, resp.ID, "server.json"))
	if err != nil {
		t.Fatal(err)
	}
	var sc struct {
		ReplaysEnabled  bool   `json:"replays_enabled"`
		ReplayDir       string `json:"replay_dir"`
		MaxReplays      int    `json:"max_replays"`
		MaxReplayMB     int    `json:"max_replay_mb"`
		MaxReplayFileMB int    `json:"max_replay_file_mb"`
	}
	if err := json.Unmarshal(raw, &sc); err != nil {
		t.Fatal(err)
	}
	if !sc.ReplaysEnabled || sc.ReplayDir != replayDir {
		t.Fatalf("server.json replays_enabled=%v replay_dir=%q, want true %q", sc.ReplaysEnabled, sc.ReplayDir, replayDir)
	}
	if sc.MaxReplays != 7 || sc.MaxReplayMB != 128 || sc.MaxReplayFileMB != 16 {
		t.Fatalf("server.json replay limits = %d/%d/%d, want 7/128/16", sc.MaxReplays, sc.MaxReplayMB, sc.MaxReplayFileMB)
	}
}

func TestRoomWithoutReplayLibraryDisablesRecording(t *testing.T) {
	h := newHarness(t, Config{}, nil)
	resp, err := h.m.Create(t.Context(), "198.51.100.16", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(h.work, resp.ID, "server.json"))
	if err != nil {
		t.Fatal(err)
	}
	var sc struct {
		ReplaysEnabled bool   `json:"replays_enabled"`
		ReplayDir      string `json:"replay_dir"`
	}
	if err := json.Unmarshal(raw, &sc); err != nil {
		t.Fatal(err)
	}
	if sc.ReplaysEnabled || sc.ReplayDir != "" {
		t.Fatalf("server.json replay settings = %v %q, want recording disabled", sc.ReplaysEnabled, sc.ReplayDir)
	}
}
func TestReaperPollsRoomsConcurrently(t *testing.T) {
	h := newHarness(t, Config{StartupGraceSec: 60}, nil)
	fast, err := h.m.Create(t.Context(), "198.51.100.18", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	slow, err := h.m.Create(t.Context(), "198.51.100.19", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	// The fast room's engine has exited without a result, which needs no status
	// call to resolve.
	endFakeSession(t, h, fast.ID, "")
	if err := os.WriteFile(filepath.Join(h.work, slow.ID, "stall_status"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		h.m.reapOnce(time.Now())
		close(done)
	}()
	waitUntil(t, "healthy sibling room removed while another status RPC stalls", func() bool {
		h.m.mu.Lock()
		defer h.m.mu.Unlock()
		_, ok := h.m.rooms[fast.ID]
		return !ok
	})
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("reaper did not finish after the stalled room RPC deadline")
	}
	h.m.mu.Lock()
	_, slowStillPresent := h.m.rooms[slow.ID]
	h.m.mu.Unlock()
	if !slowStillPresent {
		t.Fatal("slow room should remain registered")
	}
}

func TestPerIPAndTotalCapsEnforced(t *testing.T) {
	h := newHarness(t, Config{MaxRooms: 2, MaxRoomsPerIP: 1}, nil)
	first, err := h.m.Create(t.Context(), "198.51.100.3", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.m.Create(t.Context(), "198.51.100.3", sampleRequest())
	requireStatus(t, err, http.StatusTooManyRequests)
	second, err := h.m.Create(t.Context(), "198.51.100.4", sampleRequest())
	if err != nil {
		t.Fatalf("second address refused: %v", err)
	}
	_, err = h.m.Create(t.Context(), "198.51.100.5", sampleRequest())
	requireStatus(t, err, http.StatusServiceUnavailable)

	// Reaping one room frees its slot.
	h.m.remove(h.m.rooms[first.ID])
	if _, err := h.m.Create(t.Context(), "198.51.100.3", sampleRequest()); err != nil {
		t.Fatalf("slot not freed: %v", err)
	}
	_ = second
}

func TestCreatesRateLimitedPerIP(t *testing.T) {
	h := newHarness(t, Config{}, nil)
	bad := sampleRequest()
	bad.Game = "d9"
	for i := 0; i < createsPerMinute; i++ {
		_, err := h.m.Create(t.Context(), "198.51.100.6", bad)
		requireStatus(t, err, http.StatusBadRequest)
	}
	_, err := h.m.Create(t.Context(), "198.51.100.6", bad)
	requireStatus(t, err, http.StatusTooManyRequests)
}

// startLobbyHostedRound seats a lone host in a lobby and starts its round, so the
// room is live with the lobby already cleared, as after a real host Start.
func startLobbyHostedRound(t *testing.T, h *harness, srv *httptest.Server) string {
	t.Helper()
	resp, host := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	if status, _, raw := startRound(t, h, srv, "/api/rooms/"+resp.ID+"/start", resp.HostToken); status != http.StatusAccepted {
		t.Fatalf("start: %d %s", status, raw)
	}
	host.next("starting")
	return resp.ID
}

// requirePostGame fails unless the room is kept as a post-game lobby.
func requirePostGame(t *testing.T, h *harness, id string) {
	t.Helper()
	h.m.mu.Lock()
	defer h.m.mu.Unlock()
	r := h.m.rooms[id]
	if r == nil || r.lobby == nil || !r.lobby.postGame {
		t.Fatal("ended match did not open a post-game lobby")
	}
}

// A room with no lobby that was never live is still reaped once its players
// leave: the post-game rule does not apply to it.
func TestHostlessRoomNeverLiveStillReaped(t *testing.T) {
	h := newHarness(t, Config{StartupGraceSec: 60, IdleTimeoutSec: 1}, nil)
	resp, err := h.m.Create(t.Context(), "198.51.100.40", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	endFakeSession(t, h, resp.ID, "") // the engine ends an unjoined startup itself
	h.m.reapOnce(time.Now())
	if _, ok := h.m.rooms[resp.ID]; ok {
		t.Fatal("hostless room that was never live was not reaped")
	}
}

func TestEmptyRoomReapedAfterStartupGrace(t *testing.T) {
	h := newHarness(t, Config{StartupGraceSec: 1, IdleTimeoutSec: 1}, nil)
	resp, err := h.m.Create(t.Context(), "198.51.100.7", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	room := h.m.rooms[resp.ID]
	h.m.reapOnce(time.Now())
	if _, ok := h.m.rooms[resp.ID]; !ok {
		t.Fatal("room reaped inside its startup grace")
	}
	// The engine ends an unjoined startup itself: it exits with no result.
	endFakeSession(t, h, resp.ID, "")
	h.m.reapOnce(time.Now())
	if _, ok := h.m.rooms[resp.ID]; ok || len(h.reg.Servers()) != 0 {
		t.Fatal("empty room not reaped after startup grace")
	}
	select {
	case <-room.exited:
	case <-time.After(3 * time.Second):
		t.Fatal("reaped room's process still running")
	}
}
func TestCrashedRoomIsForgotten(t *testing.T) {
	h := newHarness(t, Config{}, nil)
	resp, err := h.m.Create(t.Context(), "198.51.100.9", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	if err := h.m.rooms[resp.ID].proc.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, "crashed room removed", func() bool {
		h.m.reapOnce(time.Now())
		_, ok := h.m.rooms[resp.ID]
		return !ok && len(h.reg.Servers()) == 0
	})
}

func TestStartFailuresLeaveNothingBehind(t *testing.T) {
	h := newHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4}, func(d *Deps) {
		d.Command = func(name string, args ...string) *exec.Cmd {
			return exec.Command(filepath.Join(os.TempDir(), "no-such-dxx-binary"))
		}
	})
	_, err := h.m.Create(t.Context(), "198.51.100.10", sampleRequest())
	requireStatus(t, err, http.StatusServiceUnavailable)
	if len(h.m.rooms) != 0 || len(h.reg.Servers()) != 0 {
		t.Fatal("failed start left a room behind")
	}
	if entries, _ := os.ReadDir(h.work); len(entries) != 0 {
		t.Fatalf("failed start left files: %d entries", len(entries))
	}
}

func TestIncompatibleMissionReportedAs422(t *testing.T) {
	h := newHarness(t, Config{D2Retail: true}, func(d *Deps) { d.Command = fakeCommand("incompatible") })
	req := sampleRequest()
	req.Mission = "adak"
	_, err := h.m.Create(t.Context(), "198.51.100.12", req)
	requireStatus(t, err, http.StatusUnprocessableEntity)
	if len(h.m.rooms) != 0 || len(h.reg.Servers()) != 0 {
		t.Fatal("refused mission left a room behind")
	}
}

func TestSilentRoomTimesOutAndIsCleanedUp(t *testing.T) {
	h := newHarness(t, Config{}, func(d *Deps) {
		d.Command = fakeCommand("silent")
		d.ReadyTimeout = 300 * time.Millisecond
	})
	_, err := h.m.Create(t.Context(), "198.51.100.11", sampleRequest())
	requireStatus(t, err, http.StatusServiceUnavailable)
	if len(h.m.rooms) != 0 || len(h.reg.Servers()) != 0 {
		t.Fatal("unready room left behind")
	}
}

func TestShutdownStopsRoomsAndRefusesNewOnes(t *testing.T) {
	h := newHarness(t, Config{MaxRooms: 4, MaxRoomsPerIP: 4}, nil)
	var exits []chan struct{}
	for i := 0; i < 2; i++ {
		resp, err := h.m.Create(t.Context(), fmt.Sprintf("198.51.100.2%d", i), sampleRequest())
		if err != nil {
			t.Fatal(err)
		}
		exits = append(exits, h.m.rooms[resp.ID].exited)
	}
	h.m.Close()
	if len(h.reg.Servers()) != 0 || len(h.m.rooms) != 0 {
		t.Fatal("rooms survived Close")
	}
	for _, exited := range exits {
		select {
		case <-exited:
		case <-time.After(5 * time.Second):
			t.Fatal("room process still running after Close")
		}
	}
	_, err := h.m.Create(t.Context(), "198.51.100.30", sampleRequest())
	requireStatus(t, err, http.StatusServiceUnavailable)
}

// Creates racing with shutdown must either finish or fail cleanly, and leave
// no process or registry entry behind.  Run under -race.
func TestCreatesRaceWithShutdown(t *testing.T) {
	h := newHarness(t, Config{MaxRooms: 8, MaxRoomsPerIP: 8}, nil)
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, _ = h.m.Create(t.Context(), fmt.Sprintf("203.0.113.%d", 40+i), sampleRequest())
		}(i)
	}
	time.Sleep(50 * time.Millisecond)
	h.m.Close()
	wg.Wait()
	if len(h.reg.Servers()) != 0 || len(h.m.rooms) != 0 {
		t.Fatal("room survived a create that raced with shutdown")
	}
}

func TestHTTPCreateEndpoint(t *testing.T) {
	h := newHarness(t, Config{D1Retail: true}, nil)
	mux := http.NewServeMux()
	h.m.Register(mux)

	post := func(body string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest("POST", "/api/rooms", strings.NewReader(body)))
		return rec
	}
	rec := post(`{"game":"d1","name":"Holesky Fun","mode":"team_anarchy","mission":"holesky1","max_players":3,"kill_goal":0,"time_limit":0,"password":"open-sesame","team_damage":false,"reactor_invincible":true}`)
	if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("create: %d %s", rec.Code, rec.Body)
	}
	var out Response
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || out.ID == "" || out.Token == "" || out.Game != "d1x" || !out.PasswordRequired || out.TeamDamage {
		t.Fatalf("response: %s", rec.Body)
	}
	if !out.ReactorInvincible {
		t.Fatalf("create response should enable reactor invincibility: %s", rec.Body)
	}
	raw, err := os.ReadFile(filepath.Join(h.work, out.ID, "server.json"))
	if err != nil {
		t.Fatal(err)
	}
	var cfg map[string]any
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg["team_damage"] != false {
		t.Fatalf("server.json team_damage = %v, want false", cfg["team_damage"])
	}
	if cfg["reactor_invincible"] != true {
		t.Fatalf("server.json reactor_invincible = %v, want true", cfg["reactor_invincible"])
	}
	if rec := post(`{"game":"d1","name":"Zero Level","mode":"team_anarchy","mission":"holesky1","level":0,"max_players":3}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("explicit level 0 should be rejected: %d %s", rec.Code, rec.Body)
	}
	if rec := post(`{"game":"d1","name":"x","mode":"anarchy","max_players":2,"bogus":true}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("unknown field: %d", rec.Code)
	}
	if rec := post(`{"game":"d1","name":"x","mode":"anarchy","max_players":2}`); rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "name") {
		t.Fatalf("short name: %d %s", rec.Code, rec.Body)
	}
	if rec := post(`{not json`); rec.Code != http.StatusBadRequest {
		t.Fatalf("malformed body: %d", rec.Code)
	}
	get := httptest.NewRecorder()
	mux.ServeHTTP(get, httptest.NewRequest("GET", "/api/rooms", nil))
	if get.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET /api/rooms: %d", get.Code)
	}
}

func TestNewRequiresAGameWithBinaryAndData(t *testing.T) {
	work := t.TempDir()
	auth := joinauth.New(joinauth.Options{})
	reg := registry.New(registry.Options{PollInterval: time.Hour, Auth: auth})
	br := bridge.New(bridge.Config{}, nil)
	deps := Deps{Registry: reg, Bridge: br, Auth: auth}
	if _, err := New(Config{Enabled: true, WorkDir: work}, deps); err == nil {
		t.Fatal("no games configured, yet New succeeded")
	}
	if _, err := New(Config{Enabled: true, WorkDir: work, D1XBin: filepath.Join(work, "missing"), D1DataDir: work}, deps); err == nil {
		t.Fatal("missing binary accepted")
	}
}

// waitUntil polls cond for up to five seconds.
func waitUntil(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// A gateway killed mid-run leaves room directories behind; the next start
// clears them but leaves unrelated files alone.
func TestNewClearsStaleRoomDirectories(t *testing.T) {
	work := t.TempDir()
	stale := filepath.Join(work, "room-0badf00d")
	keep := filepath.Join(work, "notes")
	for _, d := range []string{stale, keep} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	auth := joinauth.New(joinauth.Options{})
	deps := Deps{
		Registry: registry.New(registry.Options{PollInterval: time.Hour, Auth: auth}),
		Bridge:   bridge.New(bridge.Config{}, nil),
		Auth:     auth,
	}
	if _, err := New(Config{Enabled: true, WorkDir: work, D1XBin: os.Args[0], D1DataDir: work}, deps); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatal("stale room directory survived startup")
	}
	if _, err := os.Stat(keep); err != nil {
		t.Fatal("unrelated directory was removed")
	}
}

func TestAnarchyOnlyMissionRefusedInCoopBeforeSpawn(t *testing.T) {
	spawned := 0
	h := newHarness(t, Config{D2Retail: true}, func(d *Deps) {
		d.Missions = func() []*missions.Mission {
			return append(testMissions(), &missions.Mission{Slug: "brawl", Title: "Brawl", Game: "d2", LevelCount: 2, AnarchyOnly: true})
		}
		d.Command = func(name string, args ...string) *exec.Cmd {
			spawned++
			return fakeCommand("serve")(name, args...)
		}
	})
	opts := h.m.Options()["d2"]
	flagged := false
	for _, mo := range opts.Missions {
		if mo.Slug == "brawl" {
			flagged = mo.AnarchyOnly
		}
	}
	if !flagged {
		t.Fatalf("anarchy-only mission not advertised as such: %+v", opts.Missions)
	}
	req := sampleRequest()
	req.Mission, req.Mode = "brawl", "coop"
	_, err := h.m.Create(t.Context(), "198.51.100.40", req)
	requireStatus(t, err, http.StatusBadRequest)
	if spawned != 0 || len(h.reg.Servers()) != 0 {
		t.Fatalf("refused Cooperative request started %d processes and %d rooms", spawned, len(h.reg.Servers()))
	}
	req.Mode = "anarchy"
	if _, err := h.m.validate(req); err != nil {
		t.Fatalf("anarchy-only mission refused in Anarchy: %v", err)
	}
}

// Unlisted room IDs are also the invite secret, so they must be long enough
// that the unauthenticated /api/servers/{id} and /ws/game/{id} lookups cannot
// be enumerated.
func TestRoomIDsCarryEnoughInviteEntropy(t *testing.T) {
	seen := make(map[string]bool)
	for i := 0; i < 64; i++ {
		id := newID()
		if !strings.HasPrefix(id, "room-") || len(id) != len("room-")+24 {
			t.Fatalf("id %q: want room- plus 24 hex characters (96 bits)", id)
		}
		if seen[id] {
			t.Fatalf("duplicate id %q", id)
		}
		seen[id] = true
	}
}

func boolPtr(b bool) *bool { return &b }

// postRoom posts JSON to one of the room API's host endpoints.
func postRoom(t *testing.T, srv *httptest.Server, path, hostToken, body string) *http.Response {
	t.Helper()
	req, err := http.NewRequest("POST", srv.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if hostToken != "" {
		req.Header.Set("X-Host-Token", hostToken)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

// The creator needs a host token for a room that starts at once: the token is
// what authorises the host-only lobby actions.
func TestLiveRoomIssuesHostToken(t *testing.T) {
	h := newHarness(t, Config{D2Retail: true}, nil)
	resp, err := h.m.Create(t.Context(), "198.51.100.9", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	if resp.HostToken == "" {
		t.Fatal("a live room must issue its creator a host token")
	}
	if !resp.TeamDamage {
		t.Fatal("team damage should default to true")
	}
	if resp.ReactorInvincible {
		t.Fatal("reactor invincibility should default to false")
	}
	dir := filepath.Join(h.work, resp.ID)
	raw, err := os.ReadFile(filepath.Join(dir, "server.json"))
	if err != nil {
		t.Fatal(err)
	}
	var sc map[string]any
	if err := json.Unmarshal(raw, &sc); err != nil {
		t.Fatal(err)
	}
	if sc["allow_join_in_progress"] != true {
		t.Fatalf("server.json allow_join_in_progress = %v, want true by default", sc["allow_join_in_progress"])
	}
	if sc["team_damage"] != true {
		t.Fatalf("server.json team_damage = %v, want true by default", sc["team_damage"])
	}
	if sc["reactor_invincible"] != false {
		t.Fatalf("server.json reactor_invincible = %v, want false by default", sc["reactor_invincible"])
	}
}

// Join-in-progress off: newcomers are refused once the match is playing, while
// the creator and an already-admitted browser identity still pass (so a
// disconnected participant can reclaim the slot).
func TestJoinInProgressGate(t *testing.T) {
	h := newHarness(t, Config{D2Retail: true}, nil)
	req := sampleRequest()
	req.AllowJoinInProgress = boolPtr(false)
	resp, err := h.m.CreateRequest(t.Context(), Requester{IP: "198.51.100.9", Session: "sess-a"}, req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.AllowJoinInProgress {
		t.Fatal("response lost the join-in-progress setting")
	}
	dir := filepath.Join(h.work, resp.ID)
	raw, _ := os.ReadFile(filepath.Join(dir, "server.json"))
	if !strings.Contains(string(raw), `"allow_join_in_progress": false`) {
		t.Fatalf("server.json does not carry the setting: %s", raw)
	}

	// Before the match is live, a newcomer is welcome and is remembered.
	if err := h.m.AdmitJoin(resp.ID, Requester{IP: "203.0.113.5", Session: "sess-b"}); err != nil {
		t.Fatalf("pre-match newcomer refused: %v", err)
	}
	// Simulate a live match as the registry polls it.
	if err := os.WriteFile(filepath.Join(dir, "fake_state"), []byte("playing"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "players"), []byte("2"), 0o600); err != nil {
		t.Fatal(err)
	}
	h.reg.PollOnce(t.Context())
	if s, ok := h.reg.Get(resp.ID); !ok || s.State != "playing" || s.Players != 2 || s.AllowJoinInProgress {
		t.Fatalf("live room not visible as playing with join-in-progress off: %+v ok=%v", s, ok)
	}

	if err := h.m.AdmitJoin(resp.ID, Requester{IP: "203.0.113.6", Session: "sess-c"}); err == nil {
		t.Fatal("a newcomer spawned into a live match")
	} else {
		var e *Error
		if !errors.As(err, &e) || e.Status != http.StatusConflict {
			t.Fatalf("want 409 conflict, got %v", err)
		}
	}
	// The creator's session and the earlier session are participants.
	if err := h.m.AdmitJoin(resp.ID, Requester{IP: "203.0.113.250", Session: "sess-a"}); err != nil {
		t.Fatalf("creator refused from a new address: %v", err)
	}
	if err := h.m.AdmitJoin(resp.ID, Requester{IP: "203.0.113.77", Session: "sess-b"}); err != nil {
		t.Fatalf("rostered session refused its reconnect: %v", err)
	}
	// Sharing the creator's IP is not an identity: a different browser on the
	// same NAT/localhost is a newcomer and must wait for the next round.
	if err := h.m.AdmitJoin(resp.ID, Requester{IP: "198.51.100.9", Session: "sess-imposter"}); err == nil {
		t.Fatal("a different session on the creator's IP bypassed join-in-progress")
	}

	// A live Web Admin set_rules change is reflected by the registry and is
	// consulted by the gateway join gate, not just the server.json value.
	if err := os.WriteFile(filepath.Join(dir, "allow_join_in_progress"), []byte("true"), 0o600); err != nil {
		t.Fatal(err)
	}
	h.reg.PollOnce(t.Context())
	if s, ok := h.reg.Get(resp.ID); !ok || !s.AllowJoinInProgress {
		t.Fatalf("live allow_join_in_progress rule not reflected: %+v ok=%v", s, ok)
	}
	if err := h.m.AdmitJoin(resp.ID, Requester{IP: "203.0.113.6", Session: "sess-late"}); err != nil {
		t.Fatalf("newcomer still refused after the host enabled join-in-progress: %v", err)
	}

	// server.json names the creator's gateway identity for dxx-dedicated.
	raw, _ = os.ReadFile(filepath.Join(dir, "server.json"))
	var sc struct {
		JoinRoster []string `json:"join_roster"`
	}
	if err := json.Unmarshal(raw, &sc); err != nil {
		t.Fatal(err)
	}
	if len(sc.JoinRoster) == 0 {
		t.Fatal("server.json does not carry the pre-match join roster")
	}
}

// Spectating is parked.  A socket or join check that still carries the old
// spectate=1 query gets exactly the normal join gates: a newcomer to a live
// match with join-in-progress off is refused, and it is not recorded as
// admitted for another browser either.
func TestSpectateQueryGetsNoJoinInProgressBypass(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	req := sampleRequest()
	req.AllowJoinInProgress = boolPtr(false)
	resp, err := h.m.CreateRequest(t.Context(), Requester{IP: "198.51.100.9", Session: "sess-a"}, req)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(h.work, resp.ID)
	if err := os.WriteFile(filepath.Join(dir, "fake_state"), []byte("playing"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "players"), []byte("2"), 0o600); err != nil {
		t.Fatal(err)
	}
	h.reg.PollOnce(t.Context())
	if s, ok := h.reg.Get(resp.ID); !ok || s.State != "playing" || s.AllowJoinInProgress {
		t.Fatalf("live room not visible as playing with join-in-progress off: %+v ok=%v", s, ok)
	}

	watcher := Requester{IP: "203.0.113.6", Session: "sess-watch"}
	if err := h.m.AdmitJoin(resp.ID, watcher); err == nil {
		t.Fatal("a newcomer joined a live match with join-in-progress off")
	}
	for _, query := range []string{"", "?spectate=1"} {
		check, err := http.Get(srv.URL + "/api/servers/" + resp.ID + "/join-check" + query)
		if err != nil {
			t.Fatal(err)
		}
		check.Body.Close()
		if check.StatusCode != http.StatusConflict {
			t.Fatalf("join-check%s on a live match with join-in-progress off: %d, want 409", query, check.StatusCode)
		}
	}
	// Nothing was recorded for the watcher, so another browser is refused too.
	if err := h.m.AdmitJoin(resp.ID, Requester{IP: "203.0.113.9", Session: "sess-other"}); err == nil {
		t.Fatal("a refused join left the player gate open for another browser")
	}
}

// The production game socket, /ws/game/{id}, runs the join gate before it
// upgrades.  A newcomer to a live match with join-in-progress off gets 409
// with or without the legacy spectate=1 query, so the query cannot bypass the
// participant lock.
func TestGameSocketRouteRefusesSpectateQueryNewcomer(t *testing.T) {
	h := newHarness(t, Config{D2Retail: true}, nil)
	mux := http.NewServeMux()
	h.br.Register(mux)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	req := sampleRequest()
	req.AllowJoinInProgress = boolPtr(false)
	resp, err := h.m.CreateRequest(t.Context(), Requester{IP: "198.51.100.9", Session: "sess-a"}, req)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(h.work, resp.ID)
	if err := os.WriteFile(filepath.Join(dir, "fake_state"), []byte("playing"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "players"), []byte("2"), 0o600); err != nil {
		t.Fatal(err)
	}
	h.reg.PollOnce(t.Context())
	for _, query := range []string{"", "?spectate=1"} {
		r, err := http.Get(srv.URL + "/ws/game/" + resp.ID + query)
		if err != nil {
			t.Fatal(err)
		}
		r.Body.Close()
		if r.StatusCode != http.StatusConflict {
			t.Fatalf("/ws/game/{id}%s for a newcomer to a live match: %d, want 409", query, r.StatusCode)
		}
	}
}

// The creator no longer changes the map of a running match from the web
// client: the host switch-map route is gone, whatever the method or token.
func TestHostSwitchMapRouteIsGone(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, err := h.m.Create(t.Context(), "198.51.100.9", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	path := "/api/rooms/" + resp.ID + "/switch-map"
	for _, token := range []string{"", resp.HostToken} {
		r := postRoom(t, srv, path, token, `{"mission":"adak","level":2}`)
		if r.StatusCode != http.StatusNotFound && r.StatusCode != http.StatusMethodNotAllowed {
			t.Fatalf("switch-map with token %q: %d, want 404/405", token, r.StatusCode)
		}
	}
	if _, err := os.Stat(filepath.Join(h.work, resp.ID, "switch_map.json")); err == nil {
		t.Fatal("a removed route still forwarded a switch_map RPC")
	}
}

// In a staging lobby the creator controls whether latecomers may join.
func TestLobbyJoinInProgress(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	req := lobbyRequest()
	req.AllowJoinInProgress = boolPtr(false)
	resp, err := h.m.Create(t.Context(), lobbyIP, req)
	if err != nil {
		t.Fatal(err)
	}
	if !resp.Lobby || resp.HostToken == "" || resp.AllowJoinInProgress {
		t.Fatalf("bad lobby response: %+v", resp)
	}

	// The host re-enables join-in-progress from the lobby settings form.
	patch, err := http.NewRequest("PATCH", srv.URL+"/api/rooms/"+resp.ID, strings.NewReader(`{"allow_join_in_progress":true}`))
	if err != nil {
		t.Fatal(err)
	}
	patch.Header.Set("X-Host-Token", resp.HostToken)
	patch.Header.Set("Content-Type", "application/json")
	pr, err := http.DefaultClient.Do(patch)
	if err != nil {
		t.Fatal(err)
	}
	defer pr.Body.Close()
	if pr.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(pr.Body)
		t.Fatalf("lobby patch: %d %s", pr.StatusCode, body)
	}
	var st lobbyState
	if err := json.NewDecoder(pr.Body).Decode(&st); err != nil {
		t.Fatal(err)
	}
	if !st.AllowJoinInProgress {
		t.Fatalf("lobby patch did not stick: %+v", st)
	}
}

// Create Game and the lobby receive the catalog's pack tags so the shell can
// segment a large mission list.
func TestOptionsCarryMissionPacks(t *testing.T) {
	h := newHarness(t, Config{D1Retail: true, D2Retail: true}, func(d *Deps) {
		d.Missions = func() []*missions.Mission {
			return []*missions.Mission{
				{Slug: "adak", Title: "Adak", Game: "d2", Pack: "default", LevelCount: 4},
				{Slug: "extra", Title: "Extra", Game: "d2", Pack: "allmissions", LevelCount: 1},
				{Slug: "holesky1", Title: "Holesky", Game: "d1", Pack: "default", LevelCount: 1},
			}
		}
	})
	opts := h.m.Options()
	d2 := opts["d2"]
	if len(d2.Missions) != 2 || d2.Missions[0].Pack != "default" || d2.Missions[1].Pack != "allmissions" {
		t.Fatalf("D2 options lost their packs: %+v", d2.Missions)
	}
	if len(opts["d1"].Missions) != 1 || opts["d1"].Missions[0].Pack != "default" {
		t.Fatalf("D1 options lost their packs: %+v", opts["d1"].Missions)
	}
}

func TestDefaultLimits(t *testing.T) {
	h := newHarness(t, Config{}, nil)
	if h.m.cfg.MaxRooms != 32 || h.m.cfg.MaxRoomsPerIP != 2 {
		t.Fatalf("defaults = %d rooms, %d per IP; want 32, 2", h.m.cfg.MaxRooms, h.m.cfg.MaxRoomsPerIP)
	}
}

func TestStartHoldConfig(t *testing.T) {
	for _, tt := range []struct {
		name    string
		seconds *int
		want    int
	}{
		{"default", nil, 8},
		{"disabled", new(0), 0},
		{"maximum", new(60), 60},
	} {
		t.Run(tt.name, func(t *testing.T) {
			h := newHarness(t, Config{StartHoldSeconds: tt.seconds}, nil)
			resp, err := h.m.CreateRequest(t.Context(), Requester{IP: "198.51.100.8", Session: "signed-session", Account: "verified-account"}, sampleRequest())
			if err != nil {
				t.Fatal(err)
			}
			raw, err := os.ReadFile(filepath.Join(h.m.rooms[resp.ID].dir, "server.json"))
			if err != nil {
				t.Fatal(err)
			}
			var cfg struct {
				Seconds *int     `json:"start_hold_seconds"`
				Roster  []string `json:"join_roster"`
				Seats   []string `json:"start_hold_roster"`
			}
			if err := json.Unmarshal(raw, &cfg); err != nil {
				t.Fatal(err)
			}
			_, account := bridge.Identity("signed-session", "verified-account")
			if cfg.Seconds == nil || *cfg.Seconds != tt.want || len(cfg.Roster) != 2 ||
				len(cfg.Seats) != 1 || cfg.Seats[0] != fmt.Sprintf("%x", account) {
				t.Fatalf("invalid hold config: duration=%v admission=%v seats=%v", cfg.Seconds, cfg.Roster, cfg.Seats)
			}
		})
	}
	h := newHarness(t, Config{}, nil)
	for _, seconds := range []int{-1, 61} {
		cfg := h.m.cfg
		cfg.StartHoldSeconds = &seconds
		if _, err := New(cfg, h.m.deps); err == nil || !strings.Contains(err.Error(), "start_hold_seconds") {
			t.Fatalf("hold duration %d: got %v", seconds, err)
		}
	}
}

func TestMatchOverHoldConfig(t *testing.T) {
	serverJSON := func(cfg Config) map[string]any {
		h := newHarness(t, cfg, nil)
		resp, err := h.m.CreateRequest(t.Context(), Requester{IP: "198.51.100.8", Session: "signed-session", Account: "verified-account"}, sampleRequest())
		if err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(filepath.Join(h.m.rooms[resp.ID].dir, "server.json"))
		if err != nil {
			t.Fatal(err)
		}
		var out map[string]any
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	// By default the engine keeps its own hold and the lobby's time limit stands.
	def := serverJSON(Config{})
	if _, set := def["match_over_hold_ms"]; set {
		t.Fatalf("an unset hold must leave the engine default, got %v", def["match_over_hold_ms"])
	}
	// Tests shorten the hold and end the match in seconds, not whole minutes.
	tuned := serverJSON(Config{MatchOverHoldMs: new(1500), TestPlaytimeSeconds: 40})
	if tuned["match_over_hold_ms"] != float64(1500) || tuned["playtime_seconds"] != float64(40) {
		t.Fatalf("hold %v, playtime %v", tuned["match_over_hold_ms"], tuned["playtime_seconds"])
	}
	h := newHarness(t, Config{}, nil)
	for _, bad := range []func(*Config){
		func(c *Config) { c.MatchOverHoldMs = new(-1) },
		func(c *Config) { c.MatchOverHoldMs = new(60001) },
		func(c *Config) { c.TestPlaytimeSeconds = -1 },
		func(c *Config) { c.TestPlaytimeSeconds = 3601 },
	} {
		cfg := h.m.cfg
		bad(&cfg)
		if _, err := New(cfg, h.m.deps); err == nil {
			t.Fatalf("config %+v must be rejected", cfg)
		}
	}
}

// The engine freezes a finished match for five seconds with its process alive
// and its state "playing"; neither the reaper nor the idle timeout may treat
// that as the end of the room.
func TestReaperLeavesAFrozenMatchAlone(t *testing.T) {
	h := newHarness(t, Config{StartupGraceSec: 1, IdleTimeoutSec: 1}, nil)
	resp, err := h.m.Create(t.Context(), "198.51.100.7", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	r := h.m.rooms[resp.ID]
	fakeWrite(t, h, r.id, "players", "2")
	fakeWrite(t, h, r.id, "occupancy_players", "2")
	fakeWrite(t, h, r.id, "fake_state", "playing")
	// The hold lasts seconds, but let the reaper run far past every timeout.
	for _, later := range []time.Duration{time.Second, 6 * time.Second, time.Hour} {
		h.m.reapOnce(h.m.deps.Now().Add(later))
		h.m.mu.Lock()
		kept := h.m.rooms[r.id] == r
		post := r.lobby != nil && r.lobby.postGame
		h.m.mu.Unlock()
		if !kept || post {
			t.Fatalf("room changed after %v of a frozen match: kept=%v postGame=%v", later, kept, post)
		}
	}
}

func TestReaperKeepsHeldRoomStarting(t *testing.T) {
	h := newHarness(t, Config{StartupGraceSec: 1, IdleTimeoutSec: 1}, nil)
	resp, err := h.m.Create(t.Context(), "198.51.100.7", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	r := h.m.rooms[resp.ID]
	fakeWrite(t, h, r.id, "players", "0")
	fakeWrite(t, h, r.id, "occupancy_players", "1")
	fakeWrite(t, h, r.id, "held_players", "1")
	fakeWrite(t, h, r.id, "expected_players", "2")
	fakeWrite(t, h, r.id, "fake_state", "starting")
	if h.m.reapTarget(h.m.deps.Now().Add(time.Minute), r, r.rpc) {
		t.Fatal("reaper could not read the held engine status")
	}
	observed, err := h.m.status(r.rpc)
	if err != nil || observed.Players != 1 || observed.State != "starting" {
		t.Fatalf("invalid reaper occupancy: %+v, %v", observed, err)
	}
	h.reg.PollOnce(t.Context())
	if s, ok := h.reg.Get(r.id); !ok || s.State != "starting" || s.Players != 0 {
		t.Fatalf("invalid registry state during hold: %+v", s)
	}
	h.m.mu.Lock()
	defer h.m.mu.Unlock()
	if h.m.rooms[r.id] != r || h.m.liveLobbyLocked(r) == nil {
		t.Fatal("held room was removed")
	}
	st := h.m.lobbyStateLocked(r)
	if st.State != "starting" || st.HeldPlayers != 1 || st.ExpectedPlayers != 2 || r.wasLive {
		t.Fatalf("invalid lobby state during hold: %+v", st)
	}
}

func TestNextMatchUsesCurrentLobbyHoldRoster(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{StartHoldSeconds: new(9)})
	req := sampleRequest()
	req.Mode = "team_anarchy"
	req.TeamDamage = boolPtr(false)
	req.ReactorInvincible = boolPtr(true)
	resp, err := h.m.CreateRequest(t.Context(), Requester{IP: lobbyIP, Session: "previous-pilot"}, req)
	if err != nil {
		t.Fatal(err)
	}
	guest := openPostGameLobby(t, h, srv, resp.ID)
	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	st := h.m.lobbyStateLocked(r)
	r.lobby.members[0].sid = "returning-pilot"
	h.m.mu.Unlock()
	if st.TeamDamage {
		t.Fatal("team damage should stay off in the post-game lobby")
	}
	if !st.ReactorInvincible {
		t.Fatal("reactor invincibility should stay on in the post-game lobby")
	}
	startNextRound(t, srv, guest, resp.HostToken, resp.ID)

	h.m.mu.Lock()
	path := filepath.Join(r.dir, "server.json")
	h.m.mu.Unlock()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var cfg serverConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg.TeamDamage {
		t.Fatal("team damage should stay off in the next round")
	}
	if !cfg.ReactorInvincible {
		t.Fatal("reactor invincibility should stay on in the next round")
	}
	session, _ := bridge.Identity("returning-pilot", "")
	if cfg.StartHoldSeconds != 9 || len(cfg.StartHoldRoster) != 1 || cfg.StartHoldRoster[0] != fmt.Sprintf("%x", session) {
		t.Fatalf("next round duration=%d seats=%v", cfg.StartHoldSeconds, cfg.StartHoldRoster)
	}
}

// The engine admits a rostered pilot when the identity or the account the
// bridge reports for their game socket equals a start_hold_roster entry.
func TestStartHoldSeatMatchesBridgeIdentity(t *testing.T) {
	for _, tt := range []struct{ name, session, account string }{
		{"anonymous", "anon-session", ""},
		{"logged-in", "signed-session", "verified-account"},
		{"account-only", "", "verified-account"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			h := newHarness(t, Config{}, nil)
			resp, err := h.m.CreateRequest(t.Context(), Requester{IP: "198.51.100.8", Session: tt.session, Account: tt.account}, sampleRequest())
			if err != nil {
				t.Fatal(err)
			}
			raw, err := os.ReadFile(filepath.Join(h.m.rooms[resp.ID].dir, "server.json"))
			if err != nil {
				t.Fatal(err)
			}
			var cfg struct {
				Seats []string `json:"start_hold_roster"`
			}
			if err := json.Unmarshal(raw, &cfg); err != nil {
				t.Fatal(err)
			}
			session, account := bridge.Identity(tt.session, tt.account)
			if len(cfg.Seats) != 1 {
				t.Fatalf("seats = %v, want one", cfg.Seats)
			}
			if got := cfg.Seats[0]; got != fmt.Sprintf("%x", session) && got != fmt.Sprintf("%x", account) {
				t.Fatalf("seat %s matches neither bridge session %x nor account %x", got, session, account)
			}
		})
	}
}
