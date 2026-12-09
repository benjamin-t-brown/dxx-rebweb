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
			Since    json.Number `json:"since"`
			Callsign string      `json:"callsign"`
			Text     string      `json:"text"`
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
			res = string(b)
			break
		}
		list := make([]map[string]any, 0, players)
		for i := 0; i < players; i++ {
			list = append(list, map[string]any{"slot": i + 1, "name": "pilot", "state": "playing", "kills": 0, "deaths": 0})
		}
		b, _ := json.Marshal(list)
		res = string(b)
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
		body, _ := json.Marshal(map[string]any{"callsign": req.Params.Callsign, "text": req.Params.Text})
		_ = os.WriteFile(filepath.Join(dir, "lobby_say.json"), body, 0o600)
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
	if strings.Join(d1.Modes, ",") != "anarchy,coop,team_anarchy" {
		t.Fatalf("d1 modes %v", d1.Modes)
	}
	if strings.Join(d2.Modes, ",") != "anarchy,capture_flag,coop,hoard,team_anarchy" {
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

func TestEmptiedRoomReapedPromptly(t *testing.T) {
	h := newHarness(t, Config{}, nil)
	resp, err := h.m.Create(t.Context(), "198.51.100.14", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	players := filepath.Join(h.work, resp.ID, "players")
	if err := os.WriteFile(players, []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	h.m.reapOnce(now)
	if err := os.WriteFile(players, []byte("0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h.m.reapOnce(now.Add(500 * time.Millisecond))
	if _, ok := h.m.rooms[resp.ID]; ok || len(h.reg.Servers()) != 0 {
		t.Fatal("emptied room was not removed on the first empty poll")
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
	fastDir := filepath.Join(h.work, fast.ID)
	if err := os.WriteFile(filepath.Join(fastDir, "players"), []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h.m.reapOnce(time.Now()) // latch prior occupancy
	if err := os.WriteFile(filepath.Join(fastDir, "players"), []byte("0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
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

func TestRoomReaperUsesEngineOccupancyAcrossHandoffs(t *testing.T) {
	h := newHarness(t, Config{StartupGraceSec: 60, IdleTimeoutSec: 1}, nil)
	resp, err := h.m.Create(t.Context(), "198.51.100.16", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(h.work, resp.ID)
	// Match status excludes waiting players during a level sync. The dedicated
	// occupancy counter must keep the room registered through that handoff.
	if err := os.WriteFile(filepath.Join(dir, "players"), []byte("0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "occupancy_players"), []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	h.m.reapOnce(now)
	h.m.reapOnce(now.Add(3 * time.Second))
	if _, ok := h.m.rooms[resp.ID]; !ok {
		t.Fatal("room removed while engine reports a connected waiting player")
	}
	if err := os.WriteFile(filepath.Join(dir, "occupancy_players"), []byte("0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h.m.reapOnce(now.Add(4 * time.Second))
	if _, ok := h.m.rooms[resp.ID]; ok {
		t.Fatal("room remained after the engine reported no connected players")
	}
}

func TestJoinAndDepartureBetweenReaperPollsEndsStartupGrace(t *testing.T) {
	h := newHarness(t, Config{StartupGraceSec: 60, IdleTimeoutSec: 1}, nil)
	resp, err := h.m.Create(t.Context(), "198.51.100.15", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(h.work, resp.ID)
	// The engine observed a successful join and latched it, but no player is
	// present by the time the gateway's first poll runs.
	if err := os.WriteFile(filepath.Join(dir, "round_occupied"), []byte("true"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "players"), []byte("0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	h.m.reapOnce(now)
	// A directly started room (no lobby) whose host joined and left between polls is a
	// finished round: it ends startup grace by opening its post-game lobby, not by being lost.
	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	post := r != nil && r.lobby != nil && r.lobby.postGame
	h.m.mu.Unlock()
	if !post {
		t.Fatal("a directly started room whose host joined and left between polls did not open its post-game lobby")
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
	if status, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); status != http.StatusOK {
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

// A lobby-hosted match that the reaper saw live, then ended with nobody left,
// opens the post-game lobby.
func TestLobbyMatchAbortedAfterPlayOpensPostGame(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	id := startLobbyHostedRound(t, h, srv)
	fakeWrite(t, h, id, "players", "1\n")
	fakeWrite(t, h, id, "fake_state", "playing")
	h.m.reapOnce(time.Now())
	fakeWrite(t, h, id, "players", "0\n")
	fakeWrite(t, h, id, "fake_state", "waiting_for_players")
	fakeWrite(t, h, id, "ever_occupied", "true")
	h.m.reapOnce(time.Now())
	requirePostGame(t, h, id)
}

// A host who starts and aborts between two reaper polls is never seen live by
// the reaper.  The engine still latched the join, so the room is occupied and
// must still open the post-game lobby rather than being reaped.
func TestLobbyMatchAbortedBetweenPollsOpensPostGame(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	id := startLobbyHostedRound(t, h, srv)
	fakeWrite(t, h, id, "players", "0\n")
	fakeWrite(t, h, id, "fake_state", "waiting_for_players")
	fakeWrite(t, h, id, "round_occupied", "true")
	h.m.reapOnce(time.Now())
	requirePostGame(t, h, id)
}

// A round whose first player is still syncing into the server is not finished:
// the player shows in the count, so the latch set by that join proves nothing.
func TestLobbyMatchStillSyncingDoesNotOpenPostGame(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	id := startLobbyHostedRound(t, h, srv)
	fakeWrite(t, h, id, "players", "1\n")
	fakeWrite(t, h, id, "fake_state", "waiting_for_players")
	fakeWrite(t, h, id, "round_occupied", "true")
	h.m.reapOnce(time.Now())
	h.m.mu.Lock()
	r := h.m.rooms[id]
	reopened := r != nil && r.lobby != nil
	h.m.mu.Unlock()
	if reopened {
		t.Fatal("a round whose first player is still syncing was taken for a finished match")
	}
	if r == nil {
		t.Fatal("a round whose first player is still syncing was reaped")
	}
}

// The server keeps its ever-occupied latch across rounds, so a next round started
// from a post-game lobby must not be judged by it: its players may still be connecting.
func TestNextRoundNotJudgedByEarlierRoundsLatch(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, _ := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	if status, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); status != http.StatusOK {
		t.Fatalf("start: %d %s", status, raw)
	}
	finishMatch(t, h, resp.ID)
	requirePostGame(t, h, resp.ID)
	lc, _, err := dialLobby(t, srv, resp.ID, "Newbie", "", "")
	if err != nil {
		t.Fatal(err)
	}
	lc.waitState("post-game lobby", func(ev map[string]any) bool { return hasPlayer(ev, "Newbie") })
	h.m.mu.Lock()
	r := h.m.rooms[resp.ID]
	h.m.mu.Unlock()
	if status, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); status != http.StatusOK {
		t.Fatalf("next round start: %d %s", status, raw)
	}
	// The round-one join is still latched by the server.
	fakeWrite(t, h, resp.ID, "ever_occupied", "true")
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	h.m.reapOnce(time.Now())
	h.m.mu.Lock()
	reopened := r.lobby != nil
	h.m.mu.Unlock()
	if reopened {
		t.Fatal("a next round whose players are still connecting re-opened a post-game lobby")
	}
	host, _, err := dialLobby(t, srv, resp.ID, "Hostie", "", resp.HostToken)
	if err != nil {
		t.Fatalf("return to a room still awaiting its first connection: %v", err)
	}
	requireUnresolvedLobby(t, host)
	fakeWrite(t, h, resp.ID, "round_occupied", "true")
	h.m.reapOnce(time.Now())
	host.waitState("post-game after a quick abort", func(ev map[string]any) bool {
		return ev["state"] == "postgame" && ev["host"] == "Hostie"
	})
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
	h.m.reapOnce(time.Now().Add(2 * time.Minute))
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
	h.m.reapOnce(time.Now().Add(2 * time.Second))
	if _, ok := h.m.rooms[resp.ID]; ok || len(h.reg.Servers()) != 0 {
		t.Fatal("empty room not reaped after startup grace")
	}
	select {
	case <-room.exited:
	case <-time.After(3 * time.Second):
		t.Fatal("reaped room's process still running")
	}
}

func TestOccupiedRoomReapedAfterIdleTimeout(t *testing.T) {
	h := newHarness(t, Config{StartupGraceSec: 30, IdleTimeoutSec: 1}, nil)
	resp, err := h.m.Create(t.Context(), "198.51.100.8", sampleRequest())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(h.work, resp.ID)
	players := filepath.Join(dir, "players")
	if err := os.WriteFile(players, []byte("2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	h.m.reapOnce(now) // occupied: the grace no longer applies
	if err := os.WriteFile(players, []byte("0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h.m.reapOnce(now.Add(500 * time.Millisecond))
	if _, ok := h.m.rooms[resp.ID]; ok {
		t.Fatal("occupied room not reaped on first authoritative empty poll")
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
	rec := post(`{"game":"d1","name":"Holesky Fun","mode":"team_anarchy","mission":"holesky1","max_players":3,"kill_goal":0,"time_limit":0,"password":"open-sesame"}`)
	if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("create: %d %s", rec.Code, rec.Body)
	}
	var out Response
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || out.ID == "" || out.Token == "" || out.Game != "d1x" || !out.PasswordRequired {
		t.Fatalf("response: %s", rec.Body)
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

// A solo host who joins and quits a later round between reaper polls leaves the
// current round latched, so the room opens its post-game lobby inside the grace.
func TestLaterRoundAbortedBetweenPollsOpensPostGame(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, _ := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	if status, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); status != http.StatusOK {
		t.Fatalf("start: %d %s", status, raw)
	}
	finishMatch(t, h, resp.ID)
	requirePostGame(t, h, resp.ID)
	lc, _, err := dialLobby(t, srv, resp.ID, "Newbie", "", "")
	if err != nil {
		t.Fatal(err)
	}
	lc.waitState("post-game lobby", func(ev map[string]any) bool { return hasPlayer(ev, "Newbie") })
	if status, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); status != http.StatusOK {
		t.Fatalf("next round start: %d %s", status, raw)
	}
	fakeWrite(t, h, resp.ID, "round_occupied", "true")
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	h.m.reapOnce(time.Now())
	requirePostGame(t, h, resp.ID)
}

// A solo round that ended before either poller saw it play: the host's lobby
// handshake arrives before the next reap and must reach the post-game lobby,
// not a 404 that the reap would contradict.
func TestReturningHostHandshakeBeforeReapReachesPostGame(t *testing.T) {
	h, srv := newLobbyHarness(t, Config{D2Retail: true})
	resp, _ := hostedLobby(t, h, srv, lobbyRequest(), "Hostie")
	if status, _, raw := api(t, srv, "POST", "/api/rooms/"+resp.ID+"/start", resp.HostToken, ""); status != http.StatusOK {
		t.Fatalf("start: %d %s", status, raw)
	}
	fakeWrite(t, h, resp.ID, "round_occupied", "true")
	fakeWrite(t, h, resp.ID, "players", "0\n")
	fakeWrite(t, h, resp.ID, "fake_state", "waiting_for_players")
	lc, _, err := dialLobby(t, srv, resp.ID, "Hostie", "", resp.HostToken)
	if err != nil {
		t.Fatalf("returning host's handshake before the reap: %v", err)
	}
	lc.waitState("post-game lobby", func(ev map[string]any) bool { return ev["state"] == "postgame" })
	requirePostGame(t, h, resp.ID)
}
