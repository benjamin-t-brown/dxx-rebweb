// Package rooms lets players create on-demand dedicated game rooms.  Each room
// is a d1x-dedicated or d2x-dedicated process the gateway starts with a
// generated server.json, registers with the server browser and bridge, and
// reaps once nobody has been in it for long enough.
//
// Nothing here runs a shell.  The binary is executed directly with
// "-server-config <path>" and fixed flags; every player-supplied value is
// checked against an allowlist or a numeric range before it reaches a file.
package rooms

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/dxx-rebirth/dxx-gateway/internal/auth"
	"github.com/dxx-rebirth/dxx-gateway/internal/bans"
	"github.com/dxx-rebirth/dxx-gateway/internal/bridge"
	"github.com/dxx-rebirth/dxx-gateway/internal/joinauth"
	"github.com/dxx-rebirth/dxx-gateway/internal/missions"
	"github.com/dxx-rebirth/dxx-gateway/internal/registry"
	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
)

// Config is the "rooms" block of the gateway configuration.  Zero numbers take
// their defaults.  A game is offered only when both its binary and its data
// directory are set.
type Config struct {
	Enabled          bool `json:"enabled"`
	MaxRooms         int  `json:"max_rooms"`
	MaxRoomsPerIP    int  `json:"max_rooms_per_ip"`
	IdleTimeoutSec   int  `json:"idle_timeout_sec"`
	StartupGraceSec  int  `json:"startup_grace_sec"`
	StartHoldSeconds *int `json:"start_hold_seconds"` // nil defaults to 8, zero disables
	// MatchOverHoldMs is how long the engine keeps a finished match frozen on
	// screen before it exits.  Nil keeps the engine's 5 s; tests shorten it.
	MatchOverHoldMs *int `json:"match_over_hold_ms"`
	// TestPlaytimeSeconds replaces every room's time limit with this many
	// seconds.  The lobby's limit is in whole minutes; end-to-end tests need a
	// match that ends quickly.  Zero leaves the room's own limit.
	TestPlaytimeSeconds int    `json:"test_playtime_seconds"`
	D1XBin              string `json:"d1x_bin"`
	D2XBin              string `json:"d2x_bin"`
	D1DataDir           string `json:"d1_data_dir"`
	D2DataDir           string `json:"d2_data_dir"`
	// D1Retail and D2Retail run the room with retail data (data_mode retail)
	// instead of shareware.
	D1Retail bool `json:"d1_retail"`
	D2Retail bool `json:"d2_retail"`
	// MissionsDir is passed to the dedicated server as -add-missions-dir.
	// Empty uses the gateway's own missions directory.
	MissionsDir string `json:"missions_dir"`
	WorkDir     string `json:"work_dir"`
	// ReplayDir is the gateway's shared, indexed replay directory.  Empty
	// disables recording for spawned rooms.  When set, every room writes into
	// the same directory so the gateway's replay store indexes its matches and
	// retention applies gateway-wide rather than per room.
	ReplayDir string `json:"replay_dir"`
	// MaxReplays and MaxReplayMB are the recorder's retention limits.  Zero
	// uses the engine defaults (64 matches and 512 MiB).
	MaxReplays      int `json:"max_replays"`
	MaxReplayMB     int `json:"max_replay_mb"`
	MaxReplayFileMB int `json:"max_replay_file_mb"`
}

// Deps are the gateway services a room needs, plus test hooks.
type Deps struct {
	Registry *registry.Registry
	Bridge   *bridge.Bridge
	Auth     *joinauth.Store
	// Bans is the gateway-wide ban table; a matching client cannot create a
	// room or join a lobby.
	Bans *bans.Table
	// Login is the optional account gate.  Rooms created with RequireLogin
	// stay zero-login when the gate is unconfigured.
	Login *auth.Gate
	// Sessions issues the signed browser session cookie used for session bans.
	Sessions *bans.SessionCodec
	// SecureCookies marks the session cookie Secure.
	SecureCookies bool
	// Missions returns the validated catalog; rooms may only use its entries.
	Missions func() []*missions.Mission
	// PublicWSBase is the browser-facing base, e.g. "wss://play.example.com".
	PublicWSBase string
	// ClientIP names the requester for per-IP limits.
	ClientIP func(*http.Request) string
	Now      func() time.Time

	// Command builds the process to run.  Nil uses exec.Command.  Tests
	// substitute a fast fake server.
	Command func(name string, args ...string) *exec.Cmd
	// ReapEvery, ReadyTimeout override the built-in polling and startup
	// timings (tests).  Zero keeps the defaults.
	ReapEvery    time.Duration
	ReadyTimeout time.Duration
	// CountdownStep is the pause between the start countdown's lines (default
	// 1 s); HostGrace is how long a lobby waits for its host's socket to come
	// back before promoting someone (default 15 s).
	CountdownStep time.Duration
	HostGrace     time.Duration
}

// GameOptions is what a player may choose for one game.  The built-in campaign
// is not in Missions: it is DefaultMission, with DefaultLevels levels, and a
// room request without a mission plays it.
type GameOptions struct {
	Modes          []string        `json:"modes"`
	BrowserRetail  bool            `json:"browser_retail"`
	DefaultMission string          `json:"default_mission"`
	DefaultLevels  int             `json:"default_levels"`
	Missions       []MissionOption `json:"missions"`
}

// MissionOption is one catalog mission offered in the Create Game form.
type MissionOption struct {
	Slug   string `json:"slug"`
	Title  string `json:"title"`
	Pack   string `json:"pack"`
	Levels int    `json:"levels"`
	// AnarchyOnly missions cannot be played in Cooperative games.
	AnarchyOnly bool `json:"anarchy_only,omitempty"`
}

// Request is the body of POST /api/rooms.  Level is the starting level, 1 to
// the mission's level count; 0 or omitted starts at level 1.  WaitInLobby
// stages the game in a lobby until its host starts it, instead of starting the
// dedicated server at once.
type Request struct {
	Game        string `json:"game"`
	Name        string `json:"name"`
	Mode        string `json:"mode"`
	Mission     string `json:"mission,omitempty"`
	Level       *int   `json:"level,omitempty"`
	MaxPlayers  int    `json:"max_players"`
	KillGoal    int    `json:"kill_goal"`
	TimeLimit   int    `json:"time_limit"`
	Password    string `json:"password,omitempty"`
	WaitInLobby bool   `json:"wait_in_lobby,omitempty"`
	// Unlisted hides the room from GET /api/servers.  It remains joinable
	// through its invite link (/?lobby=<id>) and /api/servers/{id}.
	Unlisted bool `json:"unlisted,omitempty"`
	// RequireLogin demands a verified Discord login.  It is refused when the
	// gateway has no OAuth client configured.
	RequireLogin bool `json:"require_login,omitempty"`
	// AllowJoinInProgress admits new players into a live match.  Nil defaults
	// to true.  When false, a newcomer waits for the next round while an
	// already-rostered participant may still reclaim a disconnected slot.
	AllowJoinInProgress *bool `json:"allow_join_in_progress,omitempty"`
	// TeamDamage allows direct damage between teammates. Nil defaults to true.
	TeamDamage *bool `json:"team_damage,omitempty"`
	// ReactorInvincible prevents reactor damage in Anarchy, Team Anarchy, and CTF. Nil defaults to false.
	ReactorInvincible *bool `json:"reactor_invincible,omitempty"`
}

// Response is the reply to a successful POST /api/rooms.  Token is set only
// for a passworded room: the creator joins with it without re-entering the
// password.  A lobby reply has Lobby set, a ws_url under /ws/lobby/, and
// HostToken: the creator's key to the host-only lobby actions.  The host token
// is never shown to anyone else.
type Response struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	Game             string `json:"game"`
	WSURL            string `json:"ws_url"`
	PasswordRequired bool   `json:"password_required"`
	Unlisted         bool   `json:"unlisted,omitempty"`
	RequireLogin     bool   `json:"require_login,omitempty"`
	InviteURL        string `json:"invite_url,omitempty"`
	Token            string `json:"token,omitempty"`
	Lobby            bool   `json:"lobby,omitempty"`
	HostToken        string `json:"host_token,omitempty"`
	// AllowJoinInProgress mirrors the room setting.  It is false when
	// newcomers must wait for the next round.
	AllowJoinInProgress bool `json:"allow_join_in_progress"`
	TeamDamage          bool `json:"team_damage"`
	ReactorInvincible   bool `json:"reactor_invincible"`
}

// Requester is the authenticated context of a room creation or lobby join.
type Requester struct {
	IP            string
	Session       string
	Account       string // verified Discord user ID, when signed in
	LoginVerified bool
}

// Error is a request failure with the HTTP status it maps to.
type Error struct {
	Status int
	Msg    string
}

func (e *Error) Error() string { return e.Msg }

var (
	errClosed = &Error{http.StatusServiceUnavailable, "rooms are shutting down"}
	errFull   = &Error{http.StatusServiceUnavailable, "all rooms are in use, try again later"}
	errPerIP  = &Error{http.StatusTooManyRequests, "you already have the maximum number of rooms"}
	errRate   = &Error{http.StatusTooManyRequests, "too many rooms requested, wait a minute"}
	errHostTx = &Error{http.StatusTooManyRequests, "too many host re-entries for this room, wait a minute"}
	errStart  = &Error{http.StatusServiceUnavailable, "the room failed to start"}
	errBanned = &Error{http.StatusForbidden, "this address or session is banned from the gateway"}
	errLogin  = &Error{http.StatusForbidden, "this room requires a verified login; sign in with Discord first"}
	errNoAuth = &Error{http.StatusBadRequest, "this gateway has no account login configured, so require_login cannot be requested"}
	// errIncompatible is the engine refusing a mission its game data cannot run.
	errIncompatible = errors.New("mission does not run with this game data")
)

func invalid(format string, args ...any) *Error {
	return &Error{http.StatusBadRequest, fmt.Sprintf(format, args...)}
}

const (
	defaultMaxRooms = 32
	defaultMaxPerIP = 2
	defaultGrace    = 60 * time.Second
	defaultReady    = 8 * time.Second
	defaultReap     = 1 * time.Second
	// minPostGameGrace outlasts the host's re-seat: the browser waits at most
	// 1.5 s to flush after the engine exits plus 10 s of polling, so it has
	// navigated by about 11.5 s.  The lobby opens at the reap tick that follows
	// the disconnect, so its clock starts at the exit or just after; 20 s leaves
	// about 8 s of margin, however short the startup grace is set.
	minPostGameGrace = 20 * time.Second
	createsPerMinute = 6
	// hostTokensPerMinute bounds host-token exchanges per room, so one host cannot
	// drain the gateway-wide pool of outstanding join tokens.
	hostTokensPerMinute = 6
	engineNameMax       = 24 // the engine's NETGAME_NAME_LEN minus its terminator
	minPlayers          = 2
	maxPlayers          = 8
	maxKillGoal         = 100
	maxTimeLimitMin     = 60
	maxPasswordLen      = joinauth.MaxPasswordLen
	minNameLen          = 2
	maxNameLen          = 32
	maxRequestBytes     = 4 << 10
	statusTimeout       = 2 * time.Second
	stopTimeout         = 3 * time.Second
	logTailBytes        = 8 << 10
	// defaultMaxReplays and defaultMaxReplayMB mirror the dedicated server's
	// recorder defaults (similar/main/dedicated.cpp).  A room inherits them
	// when the gateway replay library does not specify its own retention.
	defaultMaxReplays  = 64
	defaultMaxReplayMB = 512
)

// modeTable maps the API mode names to engine mode names, per game.
var modeTable = map[string]map[string]string{
	"d1": {"anarchy": "anarchy", "team_anarchy": "team_anarchy", "coop": "cooperative"},
	"d2": {
		"anarchy": "anarchy", "team_anarchy": "team_anarchy", "coop": "cooperative",
		"capture_flag": "capture_flag", "hoard": "bounty",
	},
}

var modeOrder = [...]string{"anarchy", "team_anarchy", "capture_flag", "coop", "hoard"}

type game struct {
	key    string // registry game id: "d1x" or "d2x"
	bin    string
	data   string
	retail bool
	levels int // the built-in campaign's level count
}

// builtinMission is the title of the built-in campaign in Create Game.
const builtinMission = "Built-in Campaign"

// builtinLevels is the level count of a game's built-in campaign on the data
// set it runs with.
func builtinLevels(game string, retail bool) int {
	switch {
	case game == "d1" && retail:
		return 27
	case game == "d1":
		return 7
	case retail:
		return 24
	default:
		return 3
	}
}

// room is one running dedicated server.  Fields below mu are guarded by
// Manager.mu.
type room struct {
	id          string
	name        string
	game        string
	owner       string // requester IP; never shown to clients
	hostAccount string // verified creator account, when signed in
	// joinRoster names the gateway identities the host admitted before the
	// match: the creator and every staging-lobby member.  They may finish a
	// first join after the first player spawned even with join-in-progress off.
	joinRoster   []uint64
	unlisted     bool
	requireLogin bool
	// hostDigest is the digest of the creator's host token.  The token opens
	// host-only actions on the lobby and on the live room.
	hostDigest [sha256.Size]byte
	// allowJoinInProgress admits newcomers while the match is live.
	allowJoinInProgress bool
	// roster remembers the browser sessions and accounts admitted to this
	// room, so a disconnected participant can reclaim their slot even when
	// join-in-progress is off.  It is guarded by Manager.mu.
	roster map[string]time.Time
	// req and v are the room's settings; a host map change validates against
	// them before it reaches the dedicated server.
	req Request
	v   validated
	dir string
	rpc rpcclient.Endpoint
	ipc rpcclient.Endpoint

	started    time.Time
	exited     chan struct{} // closed once the process has exited
	exitRes    *exitResult   // how it exited; read only after exited is closed
	proc       *exec.Cmd
	logFile    *os.File
	registered bool
	// lobby is set while the room is a staging lobby with no server running
	// yet, and again after a match finishes: the persistent post-game lobby
	// shares the live server.  Start clears it once the next round is up.
	lobby *lobby
	// Chat history follows the room, while the bridge follows its current process.
	chatHistory chatHistory
	engineChat  *engineChat
	// matchNames are the callsigns as typed in the lobby at launch; names the
	// engine reports (it lowercases them) are mapped back through this list.
	matchNames []string
	// matchTeams is the immutable team plan for the current process.
	matchTeams lobbyTeams
	// wasLive is true once the dedicated server has reported play; a lobby
	// opened beside the running match shows "playing" only from then on.
	wasLive                      bool
	heldPlayers, expectedPlayers int
	startHoldRoster              []uint64
	// Only one periodic reap or lobby handshake may sample this room at a time.
	// Never acquire this lock under Manager.mu.
	reapMu sync.Mutex
}

// Manager owns the spawned rooms.
type Manager struct {
	cfg       Config
	deps      Deps
	games     map[string]game
	modes     map[string]map[string]string
	ready     time.Duration
	reap      time.Duration
	grace     time.Duration
	cdStep    time.Duration
	hostGrace time.Duration

	limiter  *joinauth.Limiter
	hostJoin *joinauth.Limiter // host-token exchanges, keyed by room id
	missions map[string]*missions.Mission

	// afterStatus, set only by tests, runs between a reap's status sample and the
	// decision made from it.
	afterStatus func(*room)
	// beforeCommit, set only by tests, runs after spawn published the engine and
	// before Start commits and acknowledges it.
	beforeCommit func(*room)
	// afterUnlist, set only by tests, runs inside Start's commit once the lobby
	// listing is withdrawn and before the exit is checked a last time.
	afterUnlist func(*room)
	// beforePublish, set only by tests, runs after a new engine registers and
	// before spawn checks that it still lives.
	beforePublish func(*room)

	// launches counts running start countdowns, which end after their launch
	// finished or was cancelled.
	launches sync.WaitGroup

	mu     sync.Mutex
	closed bool
	rooms  map[string]*room
	// staticRoster remembers browser identities admitted to a server the
	// gateway did not create (a static server from server.json).  It gives the
	// same disconnected-participant reclaim path a room has.
	staticRoster map[string]map[string]time.Time
}

// New validates cfg and prepares the work directory.  It does not start any
// process.  cfg.Enabled must be true.
func New(cfg Config, deps Deps) (*Manager, error) {
	if deps.Registry == nil || deps.Bridge == nil || deps.Auth == nil {
		return nil, errors.New("rooms: registry, bridge and auth are required")
	}
	if deps.Now == nil {
		deps.Now = time.Now
	}
	if deps.ClientIP == nil {
		deps.ClientIP = remoteHost
	}
	if deps.Command == nil {
		deps.Command = exec.Command
	}
	if cfg.MaxRooms <= 0 {
		cfg.MaxRooms = defaultMaxRooms
	}
	if cfg.MaxRoomsPerIP <= 0 {
		cfg.MaxRoomsPerIP = defaultMaxPerIP
	}
	if cfg.StartHoldSeconds == nil {
		seconds := 8
		cfg.StartHoldSeconds = &seconds
	} else if *cfg.StartHoldSeconds < 0 || *cfg.StartHoldSeconds > 60 {
		return nil, errors.New("rooms: start_hold_seconds must be between 0 and 60")
	}
	if cfg.MatchOverHoldMs != nil && (*cfg.MatchOverHoldMs < 0 || *cfg.MatchOverHoldMs > 60000) {
		return nil, errors.New("rooms: match_over_hold_ms must be between 0 and 60000")
	}
	if cfg.TestPlaytimeSeconds < 0 || cfg.TestPlaytimeSeconds > maxTimeLimitMin*60 {
		return nil, errors.New("rooms: test_playtime_seconds must be between 0 and 3600")
	}
	m := &Manager{
		cfg:          cfg,
		deps:         deps,
		games:        map[string]game{},
		modes:        modeTable,
		ready:        pick(deps.ReadyTimeout, defaultReady),
		reap:         pick(deps.ReapEvery, defaultReap),
		cdStep:       pick(deps.CountdownStep, time.Second),
		hostGrace:    pick(deps.HostGrace, 15*time.Second),
		grace:        seconds(cfg.StartupGraceSec, defaultGrace),
		limiter:      joinauth.NewLimiter(createsPerMinute, time.Minute, deps.Now),
		hostJoin:     joinauth.NewLimiter(hostTokensPerMinute, time.Minute, deps.Now),
		missions:     map[string]*missions.Mission{},
		rooms:        map[string]*room{},
		staticRoster: map[string]map[string]time.Time{},
	}
	if cfg.D1XBin != "" && cfg.D1DataDir != "" {
		m.games["d1"] = game{key: "d1x", bin: cfg.D1XBin, data: cfg.D1DataDir, retail: cfg.D1Retail, levels: builtinLevels("d1", cfg.D1Retail)}
	}
	if cfg.D2XBin != "" && cfg.D2DataDir != "" {
		m.games["d2"] = game{key: "d2x", bin: cfg.D2XBin, data: cfg.D2DataDir, retail: cfg.D2Retail, levels: builtinLevels("d2", cfg.D2Retail)}
	}
	if len(m.games) == 0 {
		return nil, errors.New("rooms: enabled but no game has both a binary and a data directory")
	}
	for g, gm := range m.games {
		if _, err := os.Stat(gm.bin); err != nil {
			return nil, fmt.Errorf("rooms: %s binary: %w", g, err)
		}
		if st, err := os.Stat(gm.data); err != nil || !st.IsDir() {
			return nil, fmt.Errorf("rooms: %s data dir %s is not a directory", g, gm.data)
		}
	}
	// Shareware missions are filtered below by the level formats that the
	// engine can load with its shareware data.
	if deps.Missions != nil {
		for _, mi := range deps.Missions() {
			if gm, ok := m.games[mi.Game]; ok && (gm.retail || sharewareMission(mi)) {
				m.missions[mi.Slug] = mi
			}
		}
	}
	if m.cfg.WorkDir == "" {
		m.cfg.WorkDir = filepath.Join(os.TempDir(), "dxx-gateway-rooms")
	}
	if err := os.MkdirAll(m.cfg.WorkDir, 0o700); err != nil {
		return nil, fmt.Errorf("rooms: work_dir: %w", err)
	}
	// Directories left by an earlier gateway that was killed before it could
	// clean up.  Files still held open by a surviving process are skipped.
	if entries, err := os.ReadDir(m.cfg.WorkDir); err == nil {
		for _, e := range entries {
			if e.IsDir() && strings.HasPrefix(e.Name(), "room-") {
				_ = os.RemoveAll(filepath.Join(m.cfg.WorkDir, e.Name()))
			}
		}
	}
	return m, nil
}

func pick(d, fallback time.Duration) time.Duration {
	if d > 0 {
		return d
	}
	return fallback
}

// postGameGrace is how long an empty post-game lobby is kept for its host to
// come back: never less than minPostGameGrace, whatever the startup grace is.
func (m *Manager) postGameGrace() time.Duration {
	if m.grace < minPostGameGrace {
		return minPostGameGrace
	}
	return m.grace
}

func seconds(n int, fallback time.Duration) time.Duration {
	if n > 0 {
		return time.Duration(n) * time.Second
	}
	return fallback
}

func remoteHost(r *http.Request) string {
	h, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return h
}

// Options reports the games, modes and missions a player can pick.  Only
// enabled games appear.
func (m *Manager) Options() map[string]GameOptions {
	out := map[string]GameOptions{}
	for g := range m.games {
		var modes []string
		for _, api := range modeOrder {
			if _, supported := m.modes[g][api]; supported {
				modes = append(modes, api)
			}
		}
		missions := make([]MissionOption, 0)
		for _, mi := range m.sortedMissions() {
			if mi.Game == g {
				missions = append(missions, MissionOption{Slug: mi.Slug, Title: mi.Title, Pack: mi.Pack, Levels: mi.LevelCount, AnarchyOnly: mi.AnarchyOnly})
			}
		}
		out[g] = GameOptions{Modes: modes, BrowserRetail: m.games[g].retail, DefaultMission: builtinMission, DefaultLevels: m.games[g].levels, Missions: missions}
	}
	return out
}

func (m *Manager) sortedMissions() []*missions.Mission {
	list := make([]*missions.Mission, 0, len(m.missions))
	for _, mi := range m.missions {
		list = append(list, mi)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Slug < list[j].Slug })
	return list
}

// Register mounts the room API and the staging lobby on mux.
func (m *Manager) Register(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/rooms", m.handleCreate)
	mux.HandleFunc("PATCH /api/rooms/{id}", m.handleLobbyPatch)
	mux.HandleFunc("POST /api/rooms/{id}/start", m.handleLobbyStart)
	mux.HandleFunc("POST /api/rooms/{id}/start/cancel", m.handleLobbyCancel)
	mux.HandleFunc("POST /api/rooms/{id}/kick", m.handleLobbyKick)
	mux.HandleFunc("POST /api/rooms/{id}/move-team", m.handleLobbyTeams("move"))
	mux.HandleFunc("POST /api/rooms/{id}/balance-teams", m.handleLobbyTeams("balance"))
	mux.HandleFunc("POST /api/rooms/{id}/auto-balance", m.handleLobbyTeams("auto-balance"))
	mux.HandleFunc("POST /api/rooms/{id}/close", m.handleLobbyClose)
	mux.HandleFunc("POST /api/rooms/{id}/host-token", m.handleHostJoinToken)
	mux.HandleFunc("GET /ws/lobby/{id}", m.handleLobbyWS)
	mux.HandleFunc("GET /api/servers/{id}/join-check", m.handleJoinCheck)
}

// Run reaps empty rooms until ctx is cancelled, then stops every room.
func (m *Manager) Run(ctx context.Context) {
	t := time.NewTicker(m.reap)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			m.Close()
			return
		case <-t.C:
			m.reapOnce(m.deps.Now())
		}
	}
}

// Servers lists the running rooms for the Web Admin: id, name, game and the
// RPC endpoint.
type Server struct {
	ID   string
	Name string
	Game string
	RPC  rpcclient.Endpoint
}

// Servers returns the running rooms.
func (m *Manager) Servers() []Server {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]Server, 0, len(m.rooms))
	for _, r := range m.rooms {
		if !r.registered || r.rpc == "" || !r.serverUp() {
			continue // no engine yet, or it has exited: nothing to administer
		}
		out = append(out, Server{ID: r.id, Name: r.name, Game: m.games[r.game].key, RPC: r.rpc})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

const (
	// rosterTTL bounds how long an admitted browser identity may reclaim its
	// slot.  Rooms are usually reaped long before this.
	rosterTTL = 6 * time.Hour
	rosterMax = 128
)

var errJoinInProgress = &Error{http.StatusConflict,
	"this match is in progress; wait for the next round, or ask the host to allow join-in-progress"}

// rememberRosterLocked notes an admitted browser identity so its owner can
// reclaim a retained slot after a disconnect.  m.mu must be held.
func (m *Manager) rememberRosterLocked(r *room, who Requester) {
	now := m.deps.Now()
	if who.Session != "" {
		r.roster["s:"+who.Session] = now
	}
	if who.Account != "" {
		r.roster["a:"+who.Account] = now
	}
	for key, at := range r.roster {
		if now.Sub(at) > rosterTTL {
			delete(r.roster, key)
		}
	}
	for len(r.roster) > rosterMax {
		var oldestKey string
		var oldest time.Time
		for key, at := range r.roster {
			if oldestKey == "" || at.Before(oldest) {
				oldestKey, oldest = key, at
			}
		}
		delete(r.roster, oldestKey)
	}
}

// participantLocked reports whether who already belongs to the room's match:
// the creator's verified account, or a browser session/account admitted
// earlier.  The requester's IP is deliberately not an identity: players
// behind the same NAT, LAN or localhost would otherwise bypass the gate.
func (m *Manager) participantLocked(r *room, who Requester) bool {
	if who.Account != "" && r.hostAccount != "" && who.Account == r.hostAccount {
		return true
	}
	return rosterHas(m.deps.Now(), r.roster, who)
}

func rosterHas(now time.Time, roster map[string]time.Time, who Requester) bool {
	if who.Session != "" {
		if at, ok := roster["s:"+who.Session]; ok && now.Sub(at) <= rosterTTL {
			return true
		}
	}
	if who.Account != "" {
		if at, ok := roster["a:"+who.Account]; ok && now.Sub(at) <= rosterTTL {
			return true
		}
	}
	return false
}

// rememberStaticLocked records a browser identity admitted to a static server.
// m.mu must be held.
func (m *Manager) rememberStaticLocked(id string, who Requester) {
	roster := m.staticRoster[id]
	if roster == nil {
		roster = map[string]time.Time{}
		m.staticRoster[id] = roster
	}
	now := m.deps.Now()
	if who.Session != "" {
		roster["s:"+who.Session] = now
	}
	if who.Account != "" {
		roster["a:"+who.Account] = now
	}
	for key, at := range roster {
		if now.Sub(at) > rosterTTL {
			delete(roster, key)
		}
	}
	for len(roster) > rosterMax {
		var oldestKey string
		var oldest time.Time
		for key, at := range roster {
			if oldestKey == "" || at.Before(oldest) {
				oldestKey, oldest = key, at
			}
		}
		delete(roster, oldestKey)
	}
}

// liveState reports the registry's view of a server: whether it is online,
// actually playing (or between rounds), and the live join-in-progress rule.
func (m *Manager) liveState(id string, fallbackAllow bool) (live bool, allow bool) {
	allow = fallbackAllow
	if m.deps.Registry == nil {
		return false, allow
	}
	s, ok := m.deps.Registry.Get(id)
	if !ok {
		return false, allow
	}
	allow = s.AllowJoinInProgress
	return s.Online && s.Players > 0 && (s.State == "playing" || s.State == "intermission"), allow
}

// AdmitJoin is the gateway's join-in-progress gate for a browser opening
// /ws/game/{id}.  A server that disallows join-in-progress admits the room
// creator and anyone already rostered (so a disconnected participant can
// reclaim the slot); a newcomer is told to wait for the next round.  Staging
// lobbies and matches that have not started are not gated here.  The setting
// comes from the registry, which reflects both the server's configuration and
// a live Web Admin set_rules change.
func (m *Manager) AdmitJoin(id string, who Requester) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := m.rooms[id]
	if r == nil {
		/* A static server has no room roster, so remember the browser
		 * identities that pass here; a reconnect can then reclaim its slot. */
		live, allow := m.liveState(id, true)
		if !live || allow || rosterHas(m.deps.Now(), m.staticRoster[id], who) {
			m.rememberStaticLocked(id, who)
			return nil
		}
		return errJoinInProgress
	}
	if r.lobby != nil && !r.lobby.live {
		return nil
	}
	live, allow := m.liveState(r.id, r.allowJoinInProgress)
	if !live || allow || m.participantLocked(r, who) {
		m.rememberRosterLocked(r, who)
		return nil
	}
	return errJoinInProgress
}

// handleJoinCheck lets the browser shell ask whether this browser may enter a
// server before it launches the engine.  A live match with join-in-progress
// off answers 409 with the same message the WebSocket gate uses, so a
// newcomer sees "wait for the next round" instead of a generic socket error,
// while a rostered participant is admitted and proceeds to the game.
func (m *Manager) handleJoinCheck(w http.ResponseWriter, req *http.Request) {
	who := Requester{IP: m.deps.ClientIP(req)}
	if m.deps.Sessions != nil {
		who.Session = m.deps.Sessions.Ensure(w, req, m.deps.SecureCookies)
	}
	if m.deps.Login != nil {
		if login, ok := m.deps.Login.Verified(req); ok {
			who.Account = login.UserID
		}
	}
	if err := m.AdmitJoin(req.PathValue("id"), who); err != nil {
		writeError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, map[string]bool{"admitted": true})
}

// Close stops every room, waits for their processes to exit and removes their
// files.  Later creates are refused.
func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	list := make([]*room, 0, len(m.rooms))
	for id, r := range m.rooms {
		list = append(list, r)
		delete(m.rooms, id)
	}
	m.mu.Unlock()
	for _, r := range list {
		m.teardown(r)
	}
}

func (m *Manager) handleCreate(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBytes)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	var req Request
	if err := dec.Decode(&req); err != nil {
		writeError(w, invalid("bad request body"))
		return
	}
	who := Requester{IP: m.deps.ClientIP(r)}
	if m.deps.Sessions != nil {
		who.Session = m.deps.Sessions.Ensure(w, r, m.deps.SecureCookies)
	}
	if m.deps.Login != nil {
		if login, ok := m.deps.Login.Verified(r); ok {
			who.LoginVerified = true
			who.Account = login.UserID
		}
	}
	resp, err := m.CreateRequest(r.Context(), who, req)
	if err != nil {
		writeError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func writeError(w http.ResponseWriter, err error) {
	var e *Error
	if !errors.As(err, &e) {
		e = &Error{http.StatusInternalServerError, "internal error"}
		log.Printf("rooms: %v", err)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(e.Status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": e.Msg})
}

// Create validates req, starts a room for ip and registers it.  The room is
// running and joinable when Create returns.  Callers that have a browser
// session or login use CreateRequest.
func (m *Manager) Create(ctx context.Context, ip string, req Request) (Response, error) {
	return m.CreateRequest(ctx, Requester{IP: ip, LoginVerified: true}, req)
}

// CreateRequest creates a room for an authenticated requester.
func (m *Manager) CreateRequest(ctx context.Context, who Requester, req Request) (Response, error) {
	if m.banned(who, !req.Unlisted) {
		return Response{}, errBanned
	}
	if req.RequireLogin {
		if m.deps.Login == nil || !m.deps.Login.Enabled() {
			return Response{}, errNoAuth
		}
		if !who.LoginVerified {
			return Response{}, errLogin
		}
	}
	if !m.limiter.Allow(who.IP) {
		return Response{}, errRate
	}
	v, err := m.validate(req)
	if err != nil {
		return Response{}, err
	}
	r, hostTok, err := m.reserve(who, req, v)
	if err != nil {
		return Response{}, err
	}
	if req.WaitInLobby {
		return m.openLobby(r, req, v, hostTok)
	}
	if err := m.spawn(ctx, r, v); err != nil {
		log.Printf("rooms: %s (%s) failed to start: %v", r.id, v.game, err)
		m.remove(r)
		if errors.Is(err, errIncompatible) {
			return Response{}, &Error{http.StatusUnprocessableEntity, "that mission does not run with this server's game data"}
		}
		return Response{}, errStart
	}
	m.mu.Lock()
	ok := !m.closed && m.rooms[r.id] == r
	if ok {
		r.startTeamPlacementLocked(v.mode)
	}
	m.mu.Unlock()
	if !ok {
		m.remove(r)
		return Response{}, errClosed
	}
	resp := Response{ID: r.id, Name: r.name, Game: m.games[v.game].key, WSURL: m.wsURL(r.id),
		PasswordRequired: v.password != "", Unlisted: v.unlisted, RequireLogin: v.requireLogin,
		HostToken: hostTok, AllowJoinInProgress: v.allowJoinInProgress, TeamDamage: v.teamDamage, ReactorInvincible: v.reactorInvincible}
	if v.unlisted {
		resp.InviteURL = m.inviteURL(r.id)
	}
	if v.password != "" {
		tok, err := m.deps.Auth.Issue(r.id)
		if err != nil {
			m.remove(r)
			return Response{}, fmt.Errorf("rooms: issue token: %w", err)
		}
		resp.Token = tok
	}
	return resp, nil
}

// banned reports whether the gateway-wide ban table refuses this requester.
// public selects whether datacenter blocklist entries apply.
func (m *Manager) banned(who Requester, public bool) bool {
	if m.deps.Bans == nil {
		return false
	}
	addr, _ := netip.ParseAddr(who.IP)
	ids := []string{who.Session}
	if who.Account != "" {
		ids = append(ids, who.Account)
	}
	_, found := m.deps.Bans.MatchAny(addr, ids, public)
	return found
}

// DisconnectMatching ends every lobby member whose address, browser session
// or verified account satisfies match.  Public is reported for the room so a
// datacenter blocklist never ejects a private room.
func (m *Manager) DisconnectMatching(match func(addr netip.Addr, sid, account string, public bool) bool) {
	if match == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, r := range m.rooms {
		if r.lobby == nil {
			continue
		}
		public := !r.unlisted
		for _, mem := range append([]*member(nil), r.lobby.members...) {
			if match(mem.addr, mem.sid, mem.account, public) {
				m.sendLocked(mem, eventFrame(true, map[string]any{"type": "kicked", "message": "You were removed by a gateway ban."}))
				mem.cancel()
			}
		}
	}
}

// Public reports whether a server id is publicly listed.  Unknown ids (static
// servers) are public.
func (m *Manager) Public(id string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := m.rooms[id]
	return r == nil || !r.unlisted
}

// validated is a Request after every check passed.
type validated struct {
	game         string
	name         string
	mode         string // engine name
	mission      string
	level        int // starting level, 1 to the mission's level count
	maxPlayers   int
	killGoal     int
	timeLimit    int
	password     string
	unlisted     bool
	requireLogin bool
	// allowJoinInProgress admits a newcomer mid-match.
	allowJoinInProgress bool
	teamDamage          bool
	reactorInvincible   bool
}

func printable(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

func (m *Manager) validate(req Request) (validated, error) {
	var v validated
	v.game = req.Game
	if _, ok := m.games[v.game]; !ok {
		return v, invalid("game must be d1 or d2, and that game must be enabled on this gateway")
	}
	v.name = strings.TrimSpace(req.Name)
	if len(v.name) < minNameLen || len(v.name) > maxNameLen || !printable(v.name) {
		return v, invalid("name must be %d to %d printable ASCII characters", minNameLen, maxNameLen)
	}
	mode, ok := m.modes[v.game][req.Mode]
	if !ok {
		return v, invalid("unsupported mode for %s", v.game)
	}
	v.mode = mode
	levels := m.games[v.game].levels
	if req.Mission != "" {
		if !missions.ValidSlug(req.Mission) {
			return v, invalid("mission must be a valid mission slug")
		}
		mi, ok := m.missions[req.Mission]
		if !ok || mi.Game != v.game {
			return v, invalid("unknown mission for %s", v.game)
		}
		// Refused here, before a dedicated server is started: the engine only
		// reports this as a generic start failure.
		if mi.AnarchyOnly && v.mode == "cooperative" {
			return v, invalid("that mission can only be played in Anarchy, not Cooperative")
		}
		v.mission = req.Mission
		levels = mi.LevelCount
	}
	v.level = 1
	if req.Level != nil {
		v.level = *req.Level
	}
	if v.level < 1 || v.level > levels {
		return v, invalid("level must be 1 to %d for this mission", levels)
	}
	if req.MaxPlayers < minPlayers || req.MaxPlayers > maxPlayers {
		return v, invalid("max_players must be %d to %d", minPlayers, maxPlayers)
	}
	if req.KillGoal < 0 || req.KillGoal > maxKillGoal {
		return v, invalid("kill_goal must be 0 to %d", maxKillGoal)
	}
	if req.TimeLimit < 0 || req.TimeLimit > maxTimeLimitMin {
		return v, invalid("time_limit must be 0 to %d minutes", maxTimeLimitMin)
	}
	if len(req.Password) > maxPasswordLen || !printable(req.Password) {
		return v, invalid("password must be up to %d printable characters", maxPasswordLen)
	}
	v.maxPlayers, v.killGoal, v.timeLimit, v.password = req.MaxPlayers, req.KillGoal, req.TimeLimit, req.Password
	v.unlisted, v.requireLogin = req.Unlisted, req.RequireLogin
	v.allowJoinInProgress = req.AllowJoinInProgress == nil || *req.AllowJoinInProgress
	v.teamDamage = req.TeamDamage == nil || *req.TeamDamage
	switch req.Mode {
	case "anarchy", "team_anarchy", "capture_flag":
		v.reactorInvincible = req.ReactorInvincible != nil && *req.ReactorInvincible
	}
	return v, nil
}

// sharewareMission accepts the single-level community missions whose regular
// level format is supported by the corresponding shareware engine.
func sharewareMission(mi *missions.Mission) bool {
	return mi != nil && mi.SharewareCompatible
}

// addJoinRoster records a browser identity the host admitted before the match.
// The dedicated server receives this list in server.json, so a lobby member
// whose first game connection completes after the first player spawned is
// still admitted when join-in-progress is off.
func (r *room) addJoinRoster(sid, account string) {
	identity, accountID := bridge.Identity(sid, account)
	for _, id := range []uint64{identity, accountID} {
		if id == 0 {
			continue
		}
		seen := false
		for _, existing := range r.joinRoster {
			if existing == id {
				seen = true
				break
			}
		}
		if !seen && len(r.joinRoster) < 256 {
			r.joinRoster = append(r.joinRoster, id)
		}
	}
}

// A seat counts once even when join_roster contains both admission aliases.
func (r *room) addStartHoldSeat(sid, account string) {
	sessionID, accountID := bridge.Identity(sid, account)
	if accountID != 0 {
		sessionID = accountID
	}
	if sessionID != 0 {
		r.startHoldRoster = append(r.startHoldRoster, sessionID)
	}
}

// reserve claims a room slot for the requester.  It fails when shutting down,
// when the server is full, or when this address already holds its share of
// rooms.  The returned host token is the creator's key to host-only actions;
// it is never shown to anyone else.
func (m *Manager) reserve(who Requester, req Request, v validated) (*room, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil, "", errClosed
	}
	if len(m.rooms) >= m.cfg.MaxRooms {
		return nil, "", errFull
	}
	owned := 0
	for _, r := range m.rooms {
		if r.owner == who.IP {
			owned++
		}
	}
	if owned >= m.cfg.MaxRoomsPerIP {
		return nil, "", errPerIP
	}
	hostTok, err := randomHex(16)
	if err != nil {
		return nil, "", err
	}
	id := newID()
	req.Password = ""
	r := &room{id: id, name: v.name, game: v.game, owner: who.IP, hostAccount: who.Account,
		started: m.deps.Now(), exited: make(chan struct{}), unlisted: v.unlisted, requireLogin: v.requireLogin,
		hostDigest: sha256.Sum256([]byte(hostTok)), allowJoinInProgress: v.allowJoinInProgress,
		roster: map[string]time.Time{}, req: req, v: v}
	r.addJoinRoster(who.Session, who.Account)
	r.addStartHoldSeat(who.Session, who.Account)
	/* The creator is a participant from the moment the room exists. */
	m.rememberRosterLocked(r, who)
	m.rooms[id] = r
	if v.requireLogin && m.deps.Login != nil {
		m.deps.Login.SetRequired(id, true)
	}
	return r, hostTok, nil
}

func newID() string {
	// Unlisted room IDs double as the invite secret, so use 96 bits of
	// randomness: GET /api/servers/{id} and /ws/game/{id} are unauthenticated
	// and an enumerable ID would let anyone join a private room.
	id, err := randomHex(12)
	if err != nil {
		panic(err)
	}
	return "room-" + id
}

func randomHex(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

func (m *Manager) wsURL(id string) string {
	return m.publicURL("/ws/game/" + id)
}

// inviteURL is the shareable page for a room or lobby.  Every lobby offers
// one; an unlisted room is reachable only through it.
func (m *Manager) inviteURL(id string) string {
	base := strings.TrimRight(m.deps.PublicWSBase, "/")
	base = strings.Replace(base, "wss://", "https://", 1)
	base = strings.Replace(base, "ws://", "http://", 1)
	return base + "/?lobby=" + id
}

// publicURL places path on the public WebSocket base.  Without one, the path stands alone.
func (m *Manager) publicURL(path string) string {
	if m.deps.PublicWSBase == "" {
		return path
	}
	return strings.TrimRight(m.deps.PublicWSBase, "/") + path
}

// serverConfig is the server.json a room starts with.  Keys follow the
// dedicated server's -server-config reader.
type serverConfig struct {
	GameName     string `json:"game_name"`
	Mode         string `json:"mode"`
	DataMode     string `json:"data_mode"`
	MaxPlayers   int    `json:"max_players"`
	PPS          int    `json:"pps"`
	PlaytimeSec  int    `json:"playtime_seconds"`
	KillGoal     int    `json:"kill_goal"`
	Intermission int    `json:"intermission_seconds"`
	VoteSec      int    `json:"intermission_vote_sec"`
	UDPPort      int    `json:"udp_port"`
	// UDPBindAddress keeps the room's native UDP socket on loopback.  Players
	// reach a room only through the gateway's IPC link, so nothing outside the
	// gateway process needs the UDP port.
	UDPBindAddress string   `json:"udp_bind_address"`
	RPCPort        int      `json:"admin_rpc_port"`
	IPCPort        int      `json:"gateway_ipc_port"`
	AdminPass      string   `json:"admin_password"`
	StateDir       string   `json:"state_dir"`
	MissionPool    []string `json:"mission_pool,omitempty"`
	StartLevel     int      `json:"start_level"`
	// Player-created rooms are private: they keep disconnected players as
	// greyed-out scoreboard entries so a reconnect can reclaim the exact
	// slot.  A standalone always-active public server leaves the engine
	// default (prune enabled).
	Visibility               string `json:"visibility"`
	PruneDisconnectedPlayers bool   `json:"prune_disconnected_players"`
	ReconnectGraceSec        int    `json:"reconnect_grace_seconds"`
	// AllowJoinInProgress admits newcomers into a live match.  When false, a
	// new player waits for the next round; a retained slot may still be
	// reclaimed by its identified owner.
	AllowJoinInProgress bool `json:"allow_join_in_progress"`
	TeamDamage          bool `json:"team_damage"`
	ReactorInvincible   bool `json:"reactor_invincible"`
	// JoinRoster names the gateway identities the host admitted before the
	// match.  dxx-dedicated admits those players' first connection even after
	// the round went live.
	JoinRoster       []string `json:"join_roster,omitempty"`
	StartHoldRoster  []string `json:"start_hold_roster"`
	StartHoldSeconds int      `json:"start_hold_seconds"`
	// MatchOverHoldMs overrides the engine's hold between the end of a match
	// and its exit; omitted, the engine keeps its default.
	MatchOverHoldMs *int `json:"match_over_hold_ms,omitempty"`
	// SingleSession makes the process serve one match: it writes
	// state/final.json and exits when the match ends or its last player
	// leaves.  The exit is the room's "game over" event.
	SingleSession bool `json:"single_session"`
	// StartupGraceSec is how long the engine waits for its first player before
	// it exits on its own, leaving no result.  The engine decides this itself,
	// serialized with the admission of a first pilot, so an expiry can never
	// cut a match that has just started.
	StartupGraceSec int `json:"startup_grace_sec"`
	// Replay recording.  A gateway-spawned room shares the gateway's replay
	// directory so the replay store can index its finished matches.  When the
	// gateway has no replay library, replays_enabled is written as false
	// instead of letting the engine default to a directory inside the room
	// work dir, which would be deleted with the room.
	ReplaysEnabled  bool   `json:"replays_enabled"`
	ReplayDir       string `json:"replay_dir,omitempty"`
	MaxReplays      int    `json:"max_replays,omitempty"`
	MaxReplayMB     int    `json:"max_replay_mb,omitempty"`
	MaxReplayFileMB int    `json:"max_replay_file_mb,omitempty"`
}

// spawn writes the room's files, starts the process and waits until its RPC
// answers.  On success the room is registered with the registry and bridge.
func (m *Manager) spawn(ctx context.Context, r *room, v validated) error {
	g := m.games[v.game]
	rpcPort, err := freeTCPPort()
	if err != nil {
		return err
	}
	ipcPort, err := freeTCPPort()
	if err != nil {
		return err
	}
	udpPort, err := freeUDPPort()
	if err != nil {
		return err
	}
	pass, err := randomHex(16)
	if err != nil {
		return err
	}
	dir := filepath.Join(m.cfg.WorkDir, r.id)
	state := filepath.Join(dir, "state")
	if err := os.MkdirAll(state, 0o700); err != nil {
		return err
	}
	dataMode := "shareware"
	if g.retail {
		dataMode = "retail"
	}
	sc := serverConfig{
		GameName: engineName(v.name), Mode: v.mode, DataMode: dataMode,
		MaxPlayers: v.maxPlayers, PPS: 20, PlaytimeSec: v.timeLimit * 60, KillGoal: v.killGoal,
		Intermission: 20, VoteSec: 15, UDPPort: udpPort, UDPBindAddress: "127.0.0.1", RPCPort: rpcPort, IPCPort: ipcPort,
		AdminPass: pass, StateDir: state, StartLevel: v.level,
		Visibility: "private", PruneDisconnectedPlayers: false, ReconnectGraceSec: 45,
		AllowJoinInProgress: v.allowJoinInProgress, TeamDamage: v.teamDamage, ReactorInvincible: v.reactorInvincible, SingleSession: true,
		StartupGraceSec:  int(m.grace / time.Second),
		StartHoldSeconds: *m.cfg.StartHoldSeconds,
		StartHoldRoster:  []string{},
		MatchOverHoldMs:  m.cfg.MatchOverHoldMs,
	}
	if m.cfg.TestPlaytimeSeconds > 0 {
		sc.PlaytimeSec = m.cfg.TestPlaytimeSeconds
	}
	/* Record into the gateway's shared replay directory so the finished match
	 * is listed and downloadable.  Without one, recording must be off: the
	 * engine's relative default would put the file inside this room's work
	 * dir, which is deleted when the room is reaped. */
	if m.cfg.ReplayDir != "" {
		sc.ReplaysEnabled = true
		sc.ReplayDir = m.cfg.ReplayDir
		sc.MaxReplays = m.cfg.MaxReplays
		if sc.MaxReplays <= 0 {
			sc.MaxReplays = defaultMaxReplays
		}
		sc.MaxReplayMB = m.cfg.MaxReplayMB
		if sc.MaxReplayMB <= 0 {
			sc.MaxReplayMB = defaultMaxReplayMB
		}
		sc.MaxReplayFileMB = m.cfg.MaxReplayFileMB
	}
	m.mu.Lock()
	for _, id := range r.joinRoster {
		sc.JoinRoster = append(sc.JoinRoster, fmt.Sprintf("%x", id))
	}
	for _, id := range r.startHoldRoster {
		sc.StartHoldRoster = append(sc.StartHoldRoster, fmt.Sprintf("%x", id))
	}
	m.mu.Unlock()
	if v.mission != "" {
		sc.MissionPool = []string{v.mission}
	}
	cfgPath := filepath.Join(dir, "server.json")
	b, err := json.MarshalIndent(sc, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(cfgPath, append(b, '\n'), 0o600); err != nil {
		return err
	}
	args := []string{"-hogdir", g.data, "-server-config", cfgPath}
	if dir := m.missionsDir(); dir != "" {
		args = append(args, "-add-missions-dir", dir)
	}
	// A previous game's result must not be mistaken for this one's: if the old
	// file cannot be cleared, the Start fails rather than risk reading it.
	if err := os.Remove(filepath.Join(state, "final.json")); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("clear previous result: %w", err)
	}
	m.mu.Lock()
	r.dir, r.rpc, r.ipc = dir, rpcEndpoint(rpcPort), rpcEndpoint(ipcPort)
	r.wasLive = false
	r.heldPlayers, r.expectedPlayers = 0, 0
	m.mu.Unlock()
	if err := m.start(r, g.bin, args); err != nil {
		return err
	}
	if err := m.waitReady(ctx, r); err != nil {
		return err
	}
	if err := m.deps.Bridge.AddServer(r.id, r.ipc); err != nil {
		return err
	}
	cfg := registry.ServerConfig{
		ID: r.id, Game: g.key, Name: v.name, RPC: r.rpc, IPC: r.ipc,
		Shareware: !g.retail, JoinPassword: v.password, Room: true,
		Unlisted: v.unlisted, RequireLogin: v.requireLogin,
		AllowJoinInProgress: &v.allowJoinInProgress,
	}
	// The server joins the registry while the lobby's listing still covers the
	// room, so the room never drops out of lookups; its join password (held as a
	// digest) stays for the live server.
	if err := m.deps.Registry.AddServer(cfg); err != nil {
		m.deps.Bridge.RemoveServer(r.id)
		return err
	}
	if m.beforePublish != nil {
		m.beforePublish(r)
	}
	// One last look at the engine before it is announced: a process that died
	// since it answered is caught here, whether or not its exit was reaped yet.
	if _, err := m.status(r.rpc); err != nil {
		m.deps.Registry.DetachServer(r.id)
		m.deps.Bridge.RemoveServer(r.id)
		return errors.New("process stopped answering before it was published: " + m.logTail(r))
	}
	m.mu.Lock()
	if m.closed || m.rooms[r.id] != r {
		// The room was closed while the server registered: undo this process's
		// entries, which teardown could not see.
		m.mu.Unlock()
		m.deps.Registry.RemoveServer(r.id)
		m.deps.Bridge.RemoveServer(r.id)
		return errClosed
	}
	select {
	case <-r.exited:
		// The engine died after it answered but before it was published: do not
		// announce it.  The room keeps its password and its lobby listing.
		m.mu.Unlock()
		m.deps.Registry.DetachServer(r.id)
		m.deps.Bridge.RemoveServer(r.id)
		return errors.New("process exited before it was published: " + m.logTail(r))
	default:
	}
	r.registered = true
	go m.pollEngineChat(r, r.engineChat)
	/* The lobby's listing is left standing: it shadows the new server, so the
	 * browser keeps showing the lobby until the caller has committed the server
	 * (handleLobbyStart drops the listing under the same lock as its last exit
	 * check).  A process that dies in between is never listed as playing. */
	m.mu.Unlock()
	return nil
}

// missionsDir is the -add-missions-dir for rooms.
func (m *Manager) missionsDir() string {
	if m.cfg.MissionsDir != "" {
		return m.cfg.MissionsDir
	}
	return ""
}

// engineName is the name the engine stores, which holds 24 characters.  The
// browser shows the full name, which the registry takes from the room config.
func engineName(name string) string {
	if len(name) > engineNameMax {
		return name[:engineNameMax]
	}
	return name
}

func rpcEndpoint(port int) rpcclient.Endpoint {
	return rpcclient.Endpoint(fmt.Sprintf("tcp:127.0.0.1:%d", port))
}

// exitResult is how one process ended; err is set before its exited channel closes.
type exitResult struct{ err error }

// start launches the process.  Its output goes to server.log in the room dir.
func (m *Manager) start(r *room, bin string, args []string) error {
	logf, err := os.Create(filepath.Join(r.dir, "server.log"))
	if err != nil {
		return err
	}
	cmd := m.deps.Command(bin, args...)
	cmd.Dir = r.dir
	cmd.Env = append(os.Environ(), "SDL_VIDEODRIVER=dummy", "SDL_AUDIODRIVER=dummy")
	cmd.Stdout = logf
	cmd.Stderr = logf
	if err := cmd.Start(); err != nil {
		logf.Close()
		return err
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		logf.Close()
		return errClosed
	}
	exited := make(chan struct{})
	res := &exitResult{}
	chatCtx, cancelChat := context.WithCancel(context.Background())
	r.engineChat = &engineChat{ctx: chatCtx, cancel: cancelChat, rpc: rpcclient.New(r.rpc)}
	r.proc, r.logFile, r.exited, r.exitRes = cmd, logf, exited, res
	m.mu.Unlock()
	go func() {
		// The outcome is published without Manager.mu, so a caller holding that lock
		// still sees the exit the moment the process is reaped.
		res.err = cmd.Wait()
		cancelChat()
		close(exited)
	}()
	return nil
}

// waitReady polls the room's RPC until it answers status.
func (m *Manager) waitReady(ctx context.Context, r *room) error {
	deadline := time.Now().Add(m.ready)
	client := rpcclient.New(r.rpc)
	for {
		var st struct{}
		callCtx, cancel := context.WithTimeout(ctx, statusTimeout)
		err := client.Call(callCtx, "status", nil, &st)
		cancel()
		if err == nil {
			return nil
		}
		select {
		case <-r.exited:
			tail := m.logTail(r)
			if strings.Contains(tail, "No compatible levels") {
				return errIncompatible
			}
			return errors.New("process exited during startup: " + tail)
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(150 * time.Millisecond):
		}
		if time.Now().After(deadline) {
			return errors.New("RPC not ready within " + m.ready.String())
		}
	}
}

func (m *Manager) logTail(r *room) string {
	b, err := os.ReadFile(filepath.Join(r.dir, "server.log"))
	if err != nil {
		return ""
	}
	if len(b) > logTailBytes {
		b = b[len(b)-logTailBytes:]
	}
	return string(bytes.TrimSpace(b))
}

// remove stops a room and forgets it.  It is safe to call more than once.
func (m *Manager) remove(r *room) {
	m.mu.Lock()
	if m.rooms[r.id] != r {
		m.mu.Unlock()
		return
	}
	delete(m.rooms, r.id)
	m.mu.Unlock()
	m.teardown(r)
}

// teardown unregisters the room, kills its process and deletes its files.
// The room must already be out of m.rooms.
func (m *Manager) teardown(r *room) {
	m.dropLobby(r)
	m.mu.Lock()
	r.stopEngineChatLocked()
	r.chatHistory = chatHistory{}
	registered, proc, logf, dir, exited := r.registered, r.proc, r.logFile, r.dir, r.exited
	m.mu.Unlock()
	if registered {
		m.deps.Registry.RemoveServer(r.id)
	}
	m.deps.Registry.RemoveLobby(r.id)
	m.deps.Bridge.RemoveServer(r.id)
	if m.deps.Login != nil {
		m.deps.Login.SetRequired(r.id, false)
	}
	if proc != nil {
		_ = proc.Process.Kill()
		select {
		case <-exited:
		case <-time.After(stopTimeout):
			log.Printf("rooms: %s did not exit after kill", r.id)
		}
	}
	if logf != nil {
		_ = logf.Close()
	}
	if dir != "" {
		_ = os.RemoveAll(dir)
	}
}

// reapOnce polls every room and removes those that are empty past their
// grace period (never occupied) or idle timeout (occupied before).
func (m *Manager) reapOnce(now time.Time) {
	type target struct {
		r   *room
		rpc rpcclient.Endpoint
	}
	m.mu.Lock()
	list := make([]target, 0, len(m.rooms))
	for _, r := range m.rooms {
		list = append(list, target{r, r.rpc})
	}
	m.mu.Unlock()
	// A slow or unavailable room must not serialize status checks for healthy
	// siblings. Each RPC already has its own deadline; run and reap each room
	// independently so a sibling can be removed as soon as its poll completes.
	var wg sync.WaitGroup
	for _, t := range list {
		t := t
		wg.Add(1)
		go func() {
			defer wg.Done()
			m.reapTarget(now, t.r, t.rpc)
		}()
	}
	wg.Wait()
}

// reapTarget reports whether the engine's status call failed, which for a room
// whose process is going away is how its exit first shows.
func (m *Manager) reapTarget(now time.Time, r *room, ep rpcclient.Endpoint) (statusFailed bool) {
	if !r.reapMu.TryLock() {
		// The poll already in flight can resolve the phase for this lobby.
		return false
	}
	defer r.reapMu.Unlock()
	m.mu.Lock()
	if m.rooms[r.id] != r {
		m.mu.Unlock()
		return false
	}
	if r.lobby != nil && !r.lobby.live {
		// A lobby with no server: staging, or post-game between matches.
		m.mu.Unlock()
		m.reapLobby(now, r)
		return false
	}
	exited := r.exited
	m.mu.Unlock()
	select {
	case <-exited:
		// The process serves one match: its exit is the end of the game.
		m.endSession(now, r)
		return false
	default:
	}
	st, err := m.status(ep)
	if err != nil {
		return true
	}
	if m.afterStatus != nil {
		m.afterStatus(r)
	}
	m.mu.Lock()
	if m.rooms[r.id] != r || r.rpc != ep {
		m.mu.Unlock()
		return false
	}
	select {
	case <-r.exited:
		// The match ended while the sample was in flight: it describes a process
		// that is gone, so it cannot decide anything.
		m.mu.Unlock()
		m.endSession(now, r)
		return false
	default:
	}
	holdChanged := r.heldPlayers != st.HeldPlayers || r.expectedPlayers != st.ExpectedPlayers
	r.heldPlayers, r.expectedPlayers = st.HeldPlayers, st.ExpectedPlayers
	started := st.State == "playing" && !r.wasLive
	r.wasLive = r.wasLive || started
	if (started || holdChanged) && r.lobby != nil && r.lobby.live {
		m.broadcastStateLocked(r)
	}
	// The engine ends a match itself, including a startup nobody joined (its
	// startup_grace_sec decision is serialized with admitting the first pilot in
	// its own loop), and its exit resolves the room above.  A status sample can
	// never decide a room's fate: it may be stale by the time it is applied.
	m.mu.Unlock()
	return false
}

// status asks a room's RPC for its view of the match.
func (m *Manager) status(ep rpcclient.Endpoint) (roomStatus, error) {
	ctx, cancel := context.WithTimeout(context.Background(), statusTimeout)
	defer cancel()
	var st struct {
		Players         int    `json:"players"`
		Occupancy       *int   `json:"occupancy_players"`
		State           string `json:"state"`
		HeldPlayers     int    `json:"held_players"`
		ExpectedPlayers int    `json:"expected_players"`
	}
	if err := rpcclient.New(ep).Call(ctx, "status", nil, &st); err != nil {
		return roomStatus{}, err
	}
	out := roomStatus{Players: st.Players, State: st.State, HeldPlayers: st.HeldPlayers, ExpectedPlayers: st.ExpectedPlayers}
	if st.Occupancy != nil {
		out.Players = *st.Occupancy
	}
	return out, nil
}

// roomStatus is the subset of a dedicated server's status the reaper uses.
type roomStatus struct {
	Players         int
	State           string
	HeldPlayers     int
	ExpectedPlayers int
}

// finalResult is state/final.json: what a single-session engine writes as its
// match ends.
type finalResult struct {
	Reason  string `json:"reason"`
	Mission string `json:"mission"`
	Title   string `json:"title"`
	Level   *int   `json:"level"`
	Players *[]struct {
		Name   *string `json:"name"`
		Slot   *int    `json:"slot"`
		Team   *string `json:"team"`
		Kills  *int    `json:"kills"`
		Deaths *int    `json:"deaths"`
	} `json:"players"`
	TeamScores *teamScorePair `json:"team_scores,omitempty"`
}

// complete reports whether every field a result must carry is present.
func (f *finalResult) complete() bool {
	if f.Reason == "" || f.Mission == "" || f.Title == "" || f.Level == nil || *f.Level < 1 || f.Players == nil {
		return false
	}
	for _, p := range *f.Players {
		if p.Name == nil || p.Kills == nil || p.Deaths == nil {
			return false
		}
	}
	return true
}

// readFinal loads the room's result file; nil means the process left none
// (it crashed or was killed before a match ran) or left an incomplete one.
func readFinal(dir string) *finalResult {
	if dir == "" {
		return nil
	}
	path := filepath.Join(dir, "state", "final.json")
	b, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var fin finalResult
	if err := json.Unmarshal(b, &fin); err != nil {
		log.Printf("rooms: unreadable %s: %v", path, err)
		return nil
	}
	if !fin.complete() {
		log.Printf("rooms: %s is not a complete result", path)
		return nil
	}
	return &fin
}

// stopServer releases a room's dedicated server: unlists it, kills the process
// if it still runs and forgets it.  The room itself stays, with its join
// password.
func (m *Manager) stopServer(r *room) {
	m.mu.Lock()
	r.stopEngineChatLocked()
	registered, proc, logf, exited := r.registered, r.proc, r.logFile, r.exited
	r.registered, r.proc, r.logFile = false, nil, nil
	r.rpc, r.ipc = "", ""
	m.mu.Unlock()
	if registered {
		m.deps.Registry.DetachServer(r.id)
	}
	m.deps.Bridge.RemoveServer(r.id)
	if proc != nil {
		_ = proc.Process.Kill()
		select {
		case <-exited:
		case <-time.After(stopTimeout):
			log.Printf("rooms: %s did not exit after kill", r.id)
		}
	}
	if logf != nil {
		_ = logf.Close()
	}
}

// resolveExit moves a room whose process has exited out of its live phase,
// waiting for a reap in flight on the same room rather than skipping past it.
// A returning pilot calls it so that the room they find is the post-game lobby.
func (m *Manager) resolveExit(r *room) {
	r.reapMu.Lock()
	defer r.reapMu.Unlock()
	m.mu.Lock()
	live := m.rooms[r.id] == r && (r.lobby == nil || r.lobby.live)
	exited := r.exited
	m.mu.Unlock()
	if !live {
		return
	}
	select {
	case <-exited:
		m.endSession(m.deps.Now(), r)
	default:
	}
}

// endSession handles a room whose dedicated process has exited.  When the
// match left a result the room becomes a post-game lobby with no server: the
// players still in the room's lobby stay, the others return to it, and the
// host's next Start spawns a fresh process.  A process that left nothing
// (crashed, or never ran a match) takes its room with it.
func (m *Manager) endSession(now time.Time, r *room) {
	m.mu.Lock()
	if m.rooms[r.id] != r {
		m.mu.Unlock()
		return
	}
	dir, res := r.dir, r.exitRes
	m.mu.Unlock()
	var exitErr error
	if res != nil {
		select {
		case <-r.exited:
			exitErr = res.err
		default:
		}
	}
	var fin *finalResult
	if exitErr == nil {
		fin = readFinal(dir)
	}
	if fin == nil {
		log.Printf("rooms: %s exited without a usable result (exit: %v); removing it", r.id, exitErr)
		m.remove(r)
		return
	}
	m.mu.Lock()
	if m.rooms[r.id] != r || r.lobby != nil && !r.lobby.live {
		m.mu.Unlock()
		return
	}
	// Pilots waiting in the read-only lobby carry over into the post-game lobby.
	var waiting []*member
	var hostName string
	if r.lobby != nil {
		waiting, hostName = r.lobby.members, r.lobby.hostName
	}
	req := r.req
	mission, title, played := fin.Mission, fin.Title, *fin.Level
	// The engine reports its built-in campaign by data-set slug; the room API
	// names it with an empty mission.
	switch mission {
	case "d2", "d2demo", "descent":
		mission = ""
	}
	if played < 1 {
		played = 1
	}
	if mission == "" {
		mission = r.v.mission
		title = m.missionTitle(mission)
	}
	scores := make([]matchScore, 0, len(*fin.Players))
	for _, p := range *fin.Players {
		row := matchScore{Name: r.rosterName(cleanChat(*p.Name)), Kills: *p.Kills, Deaths: *p.Deaths}
		if p.Slot != nil {
			row.Slot = *p.Slot
		}
		if p.Team != nil {
			row.Team = cleanChat(*p.Team)
		}
		scores = append(scores, row)
	}
	levelCount := m.games[r.v.game].levels
	if mi, ok := m.missions[mission]; ok && mission != "" {
		levelCount = mi.LevelCount
	}
	summary := &matchSummary{Mission: mission, MissionTitle: title, Level: played, LevelCount: levelCount, Players: scores}
	if registry.IsTeamMode(r.v.mode) {
		summary.TeamScores = fin.TeamScores
		if summary.TeamScores == nil {
			summary.TeamScores = &teamScorePair{}
			for _, row := range scores {
				switch strings.ToLower(row.Team) {
				case blueTeam:
					summary.TeamScores.Blue += row.Kills
				case redTeam:
					summary.TeamScores.Red += row.Kills
				}
			}
		}
		summary.Winner = summary.TeamScores.winner()
	} else {
		summary.Winner = winningName(summary.Players)
	}
	// The next match defaults to the map just played; the host may change it.
	req.Mission = mission
	req.Level = &played
	v := r.v
	v.mission, v.level = mission, played
	lb := &lobby{req: req, v: v, protected: m.deps.Auth.Required(r.id), postGame: true, summary: summary,
		members: waiting, hostName: hostName, everJoined: len(waiting) > 0, teams: r.matchTeams.clone()}
	if r.lobby != nil {
		lb.teams = r.lobby.teams
	}
	r.v = v
	r.lobby = lb
	r.started = now
	r.wasLive = false
	m.publishSummaryLocked(r, summary)
	// The post-game listing covers the room before the engine's own entry goes,
	// and both changes land under one lock so a Start cannot fall between them:
	// lookups never miss the room and the next process's registration is never
	// mistaken for this one's.  The room keeps its join password.
	m.syncLobbyLocked(r)
	r.stopEngineChatLocked()
	registered, logf := r.registered, r.logFile
	r.registered, r.proc, r.logFile = false, nil, nil
	r.rpc, r.ipc = "", ""
	if registered {
		m.deps.Registry.DetachServer(r.id)
	}
	m.deps.Bridge.RemoveServer(r.id)
	if len(waiting) > 0 {
		m.broadcastStateLocked(r) // the open window becomes the post-game lobby
	}
	m.mu.Unlock()
	if logf != nil {
		_ = logf.Close()
	}
	log.Printf("rooms: %s entered post-game lobby (%s)", r.id, fin.Reason)
}

// publishSummaryLocked posts the final scoreboard as silent system chat lines.
// m.mu must be held.
func (m *Manager) publishSummaryLocked(r *room, s *matchSummary) {
	rows := append([]matchScore(nil), s.Players...)
	sort.SliceStable(rows, func(i, j int) bool {
		a, b := rows[i], rows[j]
		if a.Kills != b.Kills {
			return a.Kills > b.Kills
		}
		if a.Deaths != b.Deaths {
			return a.Deaths < b.Deaths
		}
		return a.Name < b.Name
	})
	var spans []chatSpan
	add := func(t string, hl bool, color string) {
		if n := len(spans); n > 0 && spans[n-1].Hl == hl && spans[n-1].Color == color {
			spans[n-1].T += t
			return
		}
		spans = append(spans, chatSpan{T: t, Hl: hl, Color: color})
	}
	playerColor := func(row matchScore) string {
		if s.TeamScores != nil {
			switch strings.ToLower(strings.TrimSpace(row.Team)) {
			case blueTeam:
				return "team-blue"
			case redTeam:
				return "team-red"
			}
		} else if row.Slot > 0 {
			return fmt.Sprintf("ship-%d", row.Slot%8)
		}
		return ""
	}
	if title := cleanChat(s.MissionTitle); title != "" {
		add("Game on ", false, "")
		add(title, true, "")
		if s.LevelCount > 1 && s.Level > 0 {
			add(fmt.Sprintf(" level %d", s.Level), false, "")
		}
		add(" complete!", false, "")
	} else {
		add("Game complete!", false, "")
	}
	switch {
	case s.TeamScores != nil:
		switch s.Winner {
		case "":
			add(" No winner", false, "")
		case "Tie":
			add(" Tie: ", false, "")
			add(blueTeamName, true, "team-blue")
			add(", ", false, "")
			add(redTeamName, true, "team-red")
		case blueTeamName:
			add(" Winner: ", false, "")
			add(blueTeamName, true, "team-blue")
		case redTeamName:
			add(" Winner: ", false, "")
			add(redTeamName, true, "team-red")
		}
	case len(rows) == 0:
	case rows[0].Kills == 0:
		add(" No winner", false, "")
	case s.Winner == "Tie":
		add(" Tie: ", false, "")
		first := true
		for _, row := range rows {
			if row.Kills == rows[0].Kills {
				if !first {
					add(", ", false, "")
				}
				first = false
				add(row.Name, true, playerColor(row))
			}
		}
	case s.Winner != "":
		add(" Winner: ", false, "")
		add(s.Winner, true, playerColor(rows[0]))
	}
	var head strings.Builder
	for _, sp := range spans {
		head.WriteString(sp.T)
	}
	m.publishLineLocked(r, chatLine{Text: head.String(), Cue: "summary", Spans: spans})
	for _, row := range rows {
		tail := fmt.Sprintf(" | k/d %d/%d", row.Kills, row.Deaths)
		m.publishLineLocked(r, chatLine{Text: "- " + row.Name + tail, Cue: "summary",
			Spans: []chatSpan{{T: "- "}, {T: row.Name, Hl: true, Color: playerColor(row)}, {T: tail}}})
	}
}

const (
	blueTeamName = "Blue Team"
	redTeamName  = "Red Team"
)

func (s teamScorePair) winner() string {
	switch {
	case s.Blue == 0 && s.Red == 0:
		return ""
	case s.Blue == s.Red:
		return "Tie"
	case s.Blue > s.Red:
		return blueTeamName
	default:
		return redTeamName
	}
}

// winningName reports the match leader's callsign, or "Tie".  An empty
// scoreboard has no winner.
func winningName(rows []matchScore) string {
	if len(rows) == 0 {
		return ""
	}
	best := rows[0]
	ties := 0
	for _, row := range rows[1:] {
		if row.Kills > best.Kills {
			best, ties = row, 0
		} else if row.Kills == best.Kills {
			ties++
		}
	}
	if ties > 0 || len(rows) == 1 && best.Kills == 0 {
		return "Tie"
	}
	return best.Name
}

func freeTCPPort() (int, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port, nil
}

func freeUDPPort() (int, error) {
	c, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer c.Close()
	return c.LocalAddr().(*net.UDPAddr).Port, nil
}
