// Package registry maintains the server browser: it polls configured
// dxx-dedicated JSON-RPC sockets, accepts authenticated heartbeats from
// additional servers, and serves GET /api/servers and GET /api/ping.
package registry

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/dxx-rebirth/dxx-gateway/internal/auth"
	"github.com/dxx-rebirth/dxx-gateway/internal/bans"
	"github.com/dxx-rebirth/dxx-gateway/internal/joinauth"
	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
)

// ServerConfig describes one dxx-dedicated: a statically configured one, or a
// room the gateway spawned (see AddServer).
type ServerConfig struct {
	ID        string             `json:"id"`
	Game      string             `json:"game"` // "d1x" or "d2x"; learned from status if empty
	Name      string             `json:"name"`
	RPC       rpcclient.Endpoint `json:"rpc"`              // JSON-RPC admin socket
	IPC       rpcclient.Endpoint `json:"ipc"`              // gateway IPC socket (used by the bridge)
	Shareware bool               `json:"shareware"`        // runs shareware data
	WSURL     string             `json:"ws_url,omitempty"` // overrides PublicWSBase
	// JoinPasswordEnv names the environment variable holding the join password
	// (static configuration).  The password itself is never serialized.
	JoinPasswordEnv string `json:"join_password_env,omitempty"`
	// JoinPassword sets the join password in code (rooms).  Never serialized.
	JoinPassword string `json:"-"`
	// Room marks a server spawned by the gateway's room manager.
	Room bool `json:"-"`
	// Unlisted hides the server from GET /api/servers.  It stays joinable by
	// its id through GET /api/servers/{id} and the invite link.
	Unlisted bool `json:"unlisted,omitempty"`
	// RequireLogin makes a verified Discord login mandatory for joining and
	// for the password exchange (see auth.Gate).
	RequireLogin bool `json:"require_login,omitempty"`
	// AllowJoinInProgress admits newcomers into a live match.  Nil keeps the
	// default (true); a player room may set it false.
	AllowJoinInProgress *bool `json:"allow_join_in_progress,omitempty"`
}

// Player is the public view of a connected player (never includes the IP).
type Player struct {
	Slot   int    `json:"slot"`
	Name   string `json:"name"`
	Team   string `json:"team,omitempty"`
	Kills  int    `json:"kills"`
	Deaths int    `json:"deaths"`
	PingMS *int   `json:"ping_ms,omitempty"`
}

// IsTeamMode reports whether the engine mode uses the Blue and Red teams.
func IsTeamMode(mode string) bool {
	return mode == "team_anarchy" || mode == "capture_flag"
}

// TeamCounts is the split of the players currently listed for a team game.
type TeamCounts struct {
	Blue int `json:"blue"`
	Red  int `json:"red"`
}

// Server is one entry of GET /api/servers.
type Server struct {
	ID            string      `json:"id"`
	Name          string      `json:"name"`
	Game          string      `json:"game"`
	Mode          string      `json:"mode"`
	State         string      `json:"state,omitempty"`
	Mission       string      `json:"mission"`
	MissionTitle  string      `json:"mission_title"`
	MissionSHA256 string      `json:"mission_sha256,omitempty"`
	Level         int         `json:"level"`
	Players       int         `json:"players"`
	MaxPlayers    int         `json:"max_players"`
	PlayerList    []Player    `json:"player_list"`
	TeamCounts    *TeamCounts `json:"team_counts,omitempty"`
	PingMS        int         `json:"ping_ms"` // gateway -> server RPC round trip
	Shareware     bool        `json:"shareware"`
	WSURL         string      `json:"ws_url"`
	Online        bool        `json:"online"`
	UptimeSec     int64       `json:"uptime_sec,omitempty"`
	Source        string      `json:"source"` // "poll" or "heartbeat"
	UpdatedAt     time.Time   `json:"updated_at"`
	// PasswordRequired is true when joining needs a token from POST
	// /api/servers/{id}/auth.  The password itself is never reported.
	PasswordRequired bool `json:"password_required"`
	Room             bool `json:"room,omitempty"`
	// Unlisted servers are omitted from the browser listing but remain
	// joinable through their invite link.
	Unlisted bool `json:"unlisted,omitempty"`
	// RequireLogin is true when a verified account is needed to join.
	RequireLogin bool `json:"require_login,omitempty"`
	// AllowJoinInProgress is false when the host refuses newcomers into a
	// live match.  A browser disables Join and shows "wait for the next round".
	AllowJoinInProgress bool `json:"allow_join_in_progress"`
}

func (s *Server) countTeams() {
	s.TeamCounts = nil
	if !IsTeamMode(s.Mode) {
		return
	}
	counts := &TeamCounts{}
	for _, p := range s.PlayerList {
		switch p.Team {
		case "blue":
			counts.Blue++
		case "red":
			counts.Red++
		}
	}
	s.TeamCounts = counts
}

// Caller is the part of rpcclient.Client the registry needs.
type Caller interface {
	Call(ctx context.Context, method string, params, out any) error
}

// Options configures a Registry.
type Options struct {
	Servers        []ServerConfig
	PublicWSBase   string // e.g. "wss://play.example.com"; ws_url = base + /ws/game/<id>
	HeartbeatToken string // empty disables POST /api/heartbeat
	HeartbeatTTL   time.Duration
	PollInterval   time.Duration
	// MissionSHA returns the catalog hash for a mission slug.
	MissionSHA func(slug string) (string, bool)
	// NewCaller overrides how RPC clients are built (tests).
	NewCaller func(rpcclient.Endpoint) Caller
	Now       func() time.Time
	// Auth holds join passwords and tokens.  Nil gets a private store.  Share
	// it with the bridge so tokens minted here are honoured there.
	Auth *joinauth.Store
	// ClientIP returns the address used to rate-limit password attempts.  Nil
	// uses the peer address.
	ClientIP func(*http.Request) string
	// Bans blocks banned clients from the password exchange and the invite
	// lookup.  Nil disables the check.
	Bans *bans.Table
	// Session returns the verified browser session ID for a request.
	Session func(*http.Request) string
	// Login is the optional account gate.  Nil keeps every server zero-login.
	Login *auth.Gate
}

const maxHeartbeatServers = 64

var idRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

// entry is one server the registry polls: configured at startup or added live.
type entry struct {
	cfg    ServerConfig
	caller Caller
}

// Registry is the server browser state.  Servers may be added and removed
// while it serves requests.
type Registry struct {
	opts Options
	auth *joinauth.Store

	mu      sync.RWMutex
	servers map[string]*entry
	order   []string // ids in add order; configured servers keep config order
	polled  map[string]*Server
	beats   map[string]*Server
	lobbies map[string]*Server // staging rooms: listed, but no server answers yet
	streams streamSubscriptions
}

// New builds a registry.  Static server ids must be unique and well formed.
// It panics on a join password longer than joinauth.MaxPasswordLen, which is
// a configuration error caught before the gateway serves anything.
func New(o Options) *Registry {
	if o.HeartbeatTTL <= 0 {
		o.HeartbeatTTL = 30 * time.Second
	}
	if o.PollInterval <= 0 {
		o.PollInterval = 5 * time.Second
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.NewCaller == nil {
		o.NewCaller = func(e rpcclient.Endpoint) Caller { return rpcclient.New(e) }
	}
	if o.Auth == nil {
		o.Auth = joinauth.New(joinauth.Options{Now: o.Now})
	}
	r := &Registry{opts: o, auth: o.Auth, servers: map[string]*entry{}, polled: map[string]*Server{}, beats: map[string]*Server{}, lobbies: map[string]*Server{}, streams: newStreamSubscriptions()}
	for _, s := range o.Servers {
		if err := r.addLocked(s); err != nil {
			panic(fmt.Sprintf("registry: server %q: %v", s.ID, err))
		}
		if s.RequireLogin && o.Login != nil {
			o.Login.SetRequired(s.ID, true)
		}
	}
	return r
}

// Auth returns the join password store.
func (r *Registry) Auth() *joinauth.Store { return r.auth }

// AddServer registers a server at runtime and polls it once, so it is listed
// as soon as this returns.  The id must be unused.
func (r *Registry) AddServer(cfg ServerConfig) error {
	r.mu.Lock()
	if err := r.addLocked(cfg); err != nil {
		r.mu.Unlock()
		return err
	}
	e := r.servers[cfg.ID]
	r.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	r.storePoll(e, r.poll(ctx, e))
	return nil
}

// addLocked validates cfg and records it.  r.mu must be held (New runs before
// the registry is shared, so it needs no lock).
func (r *Registry) addLocked(cfg ServerConfig) error {
	if !idRe.MatchString(cfg.ID) {
		return fmt.Errorf("bad id %q", cfg.ID)
	}
	if _, dup := r.servers[cfg.ID]; dup {
		return fmt.Errorf("id %q already registered", cfg.ID)
	}
	if cfg.RPC != "" {
		if _, _, err := cfg.RPC.Parse(); err != nil {
			return err
		}
	}
	if cfg.JoinPassword != "" {
		if err := r.auth.SetPassword(cfg.ID, cfg.JoinPassword); err != nil {
			return err
		}
	}
	r.servers[cfg.ID] = &entry{cfg: cfg, caller: r.opts.NewCaller(cfg.RPC)}
	r.order = append(r.order, cfg.ID)
	return nil
}

// RemoveServer unregisters a server, drops its listing and forgets its join
// password and tokens.  Unknown ids are ignored.
func (r *Registry) RemoveServer(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.servers[id]; !ok {
		return
	}
	delete(r.servers, id)
	delete(r.polled, id)
	for i, o := range r.order {
		if o == id {
			r.order = append(r.order[:i], r.order[i+1:]...)
			break
		}
	}
	r.auth.Forget(id)
	r.notifyStreamsLocked(id)
}

// DetachServer unregisters a server and its polled listing like RemoveServer,
// but keeps the room's join password and tokens: the room outlives the process
// as a server-less lobby, and its next server takes the same id.  Unknown ids
// are ignored.
func (r *Registry) DetachServer(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.servers[id]; !ok {
		return
	}
	delete(r.servers, id)
	delete(r.polled, id)
	for i, o := range r.order {
		if o == id {
			r.order = append(r.order[:i], r.order[i+1:]...)
			break
		}
	}
	r.notifyStreamsLocked(id)
}

// SetLobby lists a staging lobby: a room whose dedicated server has not been
// started yet.  It is never polled.  Calling it again replaces the listing.
// The id must be well formed and must not belong to a server.
func (r *Registry) SetLobby(s Server) error {
	if !idRe.MatchString(s.ID) {
		return fmt.Errorf("bad lobby id %q", s.ID)
	}
	s.State, s.Source, s.Online = "lobby", "lobby", true
	s.countTeams()
	s.Room = true
	s.RequireLogin = r.loginRequired(s.ID)
	if s.PlayerList == nil {
		s.PlayerList = []Player{}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, owned := r.servers[s.ID]; owned {
		return fmt.Errorf("id %q belongs to a configured server", s.ID)
	}
	r.lobbies[s.ID] = &s
	r.notifyStreamsLocked(s.ID)
	return nil
}

// SetPostGame overrides a running room's browser listing with its persistent
// post-game lobby.  The match is over, but the room stays joinable and the
// host can start the next round from the same lobby.  The server keeps its
// configuration entry, so a later RemoveLobby uncovers the live listing again.
func (r *Registry) SetPostGame(s Server) error {
	if !idRe.MatchString(s.ID) {
		return fmt.Errorf("bad post-game id %q", s.ID)
	}
	s.State, s.Source, s.Online = "postgame", "postgame", true
	s.countTeams()
	s.Room = true
	s.RequireLogin = r.loginRequired(s.ID)
	if s.PlayerList == nil {
		s.PlayerList = []Player{}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.lobbies[s.ID] = &s
	r.notifyStreamsLocked(s.ID)
	return nil
}

// RemoveLobby drops a staging or post-game lobby, along with its join password
// and tokens.  Unknown ids are ignored, so a room that never was a lobby is
// untouched.
func (r *Registry) RemoveLobby(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.lobbies[id]; !ok {
		return
	}
	delete(r.lobbies, id)
	r.auth.Forget(id)
	r.notifyStreamsLocked(id)
}

// UnlistLobby drops a staging lobby's listing but keeps its join password and
// tokens, for the server that takes its place under the same id.
func (r *Registry) UnlistLobby(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.lobbies[id]; ok {
		delete(r.lobbies, id)
		r.notifyStreamsLocked(id)
	}
}

// Register mounts the browser API on mux.
func (r *Registry) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/servers", r.handleServers)
	mux.HandleFunc("GET /api/servers/stream", r.handleStream)
	mux.HandleFunc("GET /api/servers/{id}", r.handleServer)
	mux.HandleFunc("GET /api/ping", r.handlePing)
	mux.HandleFunc("POST /api/heartbeat", r.handleHeartbeat)
	mux.HandleFunc("POST /api/servers/{id}/auth", r.handleAuth)
}

// Run polls until ctx is cancelled.
func (r *Registry) Run(ctx context.Context) {
	r.PollOnce(ctx)
	t := time.NewTicker(r.opts.PollInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			r.PollOnce(ctx)
		}
	}
}

// PollOnce queries every registered server concurrently.
func (r *Registry) PollOnce(ctx context.Context) {
	r.expireHeartbeats()
	r.mu.RLock()
	entries := make([]*entry, 0, len(r.order))
	for _, id := range r.order {
		entries = append(entries, r.servers[id])
	}
	r.mu.RUnlock()
	var wg sync.WaitGroup
	for _, e := range entries {
		wg.Add(1)
		go func(e *entry) {
			defer wg.Done()
			r.storePoll(e, r.poll(ctx, e))
		}(e)
	}
	wg.Wait()
}

// storePoll records a poll result, unless the server was removed meanwhile.
func (r *Registry) storePoll(e *entry, s *Server) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.servers[e.cfg.ID] == e {
		s.PasswordRequired = r.auth.Required(e.cfg.ID)
		previous := r.polled[e.cfg.ID]
		r.polled[e.cfg.ID] = s
		if previous == nil || !sameListing(*previous, *s) {
			r.notifyStreamsLocked(e.cfg.ID)
		}
	}
}

type statusReply struct {
	Name       string `json:"name"`
	Game       string `json:"game"`
	Mode       string `json:"mode"`
	State      string `json:"state"`
	Mission    string `json:"mission"`
	Title      string `json:"title"`
	Level      int    `json:"level"`
	Players    int    `json:"players"`
	MaxPlayers int    `json:"max_players"`
	Uptime     int64  `json:"uptime_sec"`
	// AllowJoinInProgress is the live rule, including a Web Admin set_rules
	// change.  Nil keeps the configured value.
	AllowJoinInProgress *bool `json:"allow_join_in_progress"`
}

type playerReply struct {
	Slot   int     `json:"slot"`
	Name   string  `json:"name"`
	State  string  `json:"state"`
	Team   *string `json:"team"`
	Kills  int     `json:"kills"`
	Deaths int     `json:"deaths"`
}

func (r *Registry) wsURL(cfg ServerConfig) string {
	if cfg.WSURL != "" {
		return cfg.WSURL
	}
	if r.opts.PublicWSBase == "" {
		return ""
	}
	return strings.TrimRight(r.opts.PublicWSBase, "/") + "/ws/game/" + cfg.ID
}

func (r *Registry) poll(ctx context.Context, e *entry) *Server {
	cfg, c := e.cfg, e.caller
	now := r.opts.Now()
	out := &Server{ID: cfg.ID, Name: cfg.Name, Game: cfg.Game, Shareware: cfg.Shareware, WSURL: r.wsURL(cfg), Source: "poll", UpdatedAt: now, PlayerList: []Player{}, Room: cfg.Room, Unlisted: cfg.Unlisted, RequireLogin: r.loginRequired(cfg.ID), AllowJoinInProgress: cfg.AllowJoinInProgress == nil || *cfg.AllowJoinInProgress}
	var st statusReply
	start := time.Now()
	if err := c.Call(ctx, "status", nil, &st); err != nil {
		return out // offline
	}
	out.PingMS = int(time.Since(start) / time.Millisecond)
	var pl []playerReply
	if err := c.Call(ctx, "players", nil, &pl); err != nil {
		pl = nil
	}
	out.Online = true
	if st.AllowJoinInProgress != nil {
		out.AllowJoinInProgress = *st.AllowJoinInProgress
	}
	if st.Name != "" && cfg.Name == "" {
		out.Name = clean(st.Name, 64)
	}
	if out.Name == "" {
		out.Name = cfg.ID
	}
	if cfg.Game == "" {
		out.Game = st.Game
	}
	out.Mode, out.State = clean(st.Mode, 32), clean(st.State, 32)
	out.Mission, out.MissionTitle = clean(st.Mission, 32), clean(st.Title, 64)
	out.Level, out.Players, out.MaxPlayers, out.UptimeSec = st.Level, st.Players, st.MaxPlayers, st.Uptime
	if r.opts.MissionSHA != nil {
		if sha, ok := r.opts.MissionSHA(st.Mission); ok {
			out.MissionSHA256 = sha
		}
	}
	for _, p := range pl {
		if p.State == "empty" || p.State == "disconnected" {
			continue
		}
		pp := Player{Slot: p.Slot, Name: clean(p.Name, 32), Kills: p.Kills, Deaths: p.Deaths}
		if p.Team != nil {
			pp.Team = clean(*p.Team, 8)
		}
		out.PlayerList = append(out.PlayerList, pp)
	}
	out.countTeams()
	return out
}

// clean strips control and non-ASCII characters and caps the length.
func clean(s string, max int) string {
	var b strings.Builder
	for _, c := range s {
		if c >= 0x20 && c < 0x7f && b.Len() < max {
			b.WriteRune(c)
		}
	}
	return b.String()
}

func (r *Registry) expireHeartbeats() {
	now := r.opts.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	for id, s := range r.beats {
		if now.Sub(s.UpdatedAt) > r.opts.HeartbeatTTL {
			delete(r.beats, id)
			r.notifyStreamsLocked(id)
		}
	}
}

// Servers returns the current list: polled servers in add order followed by
// live heartbeat servers and lobbies, sorted by id.
func (r *Registry) Servers() []Server {
	r.expireHeartbeats()
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]Server, 0, len(r.polled)+len(r.beats))
	for _, id := range r.order {
		if s := r.polled[id]; s != nil {
			if s.Unlisted {
				continue
			}
			// A post-game lobby overrides the still-running server's listing:
			// the match is over, so the browser must offer the lobby instead.
			if r.lobbies[id] != nil {
				continue
			}
			v := *s
			v.PasswordRequired = r.auth.Required(id)
			v.RequireLogin = r.loginRequired(id)
			out = append(out, v)
		}
	}
	var extra []Server
	for _, s := range r.beats {
		extra = append(extra, *s)
	}
	for _, s := range r.lobbies {
		if s.Unlisted {
			continue
		}
		v := *s
		v.PasswordRequired = r.auth.Required(s.ID)
		v.RequireLogin = r.loginRequired(s.ID)
		extra = append(extra, v)
	}
	sort.Slice(extra, func(i, j int) bool { return extra[i].ID < extra[j].ID })
	return append(out, extra...)
}

// Get returns one server or staging lobby by id, including an unlisted one, so
// an invite link can resolve it.  It is not a directory: the id must be known.
func (r *Registry) Get(id string) (Server, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if s := r.lobbies[id]; s != nil {
		v := *s
		v.PasswordRequired = r.auth.Required(id)
		v.RequireLogin = r.loginRequired(id)
		return v, true
	}
	if s := r.polled[id]; s != nil {
		v := *s
		v.PasswordRequired = r.auth.Required(id)
		v.RequireLogin = r.loginRequired(id)
		return v, true
	}
	if s := r.beats[id]; s != nil && r.opts.Now().Sub(s.UpdatedAt) <= r.opts.HeartbeatTTL {
		v := *s
		return v, true
	}
	return Server{}, false
}

// Unlisted reports whether id is hidden from the browser listing.
func (r *Registry) Unlisted(id string) bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if s := r.polled[id]; s != nil {
		return s.Unlisted
	}
	if s := r.lobbies[id]; s != nil {
		return s.Unlisted
	}
	return false
}

func (r *Registry) loginRequired(id string) bool {
	return r.opts.Login != nil && r.opts.Login.Required(id)
}

func (r *Registry) handleServers(w http.ResponseWriter, req *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(r.serverSnapshot())
}

// handleServer returns one server by id, including an unlisted room reached
// through its invite link.  It never lists the room in the browser.
func (r *Registry) handleServer(w http.ResponseWriter, req *http.Request) {
	s, ok := r.Get(req.PathValue("id"))
	if !ok {
		writeJSONError(w, http.StatusNotFound, "unknown server")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(s)
}

// handlePing answers instantly with a tiny body so clients can time the round trip.
func (r *Registry) handlePing(w http.ResponseWriter, req *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write([]byte(`{"pong":true,"t":` + itoa(r.opts.Now().UnixMilli()) + "}\n"))
}

func itoa(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}

type heartbeat struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Game          string `json:"game"`
	Mode          string `json:"mode"`
	Mission       string `json:"mission"`
	MissionTitle  string `json:"mission_title"`
	MissionSHA256 string `json:"mission_sha256"`
	Level         int    `json:"level"`
	Players       int    `json:"players"`
	MaxPlayers    int    `json:"max_players"`
	// Spectating is parked.  Older dedicated servers still send these two
	// fields, so they are accepted and ignored rather than refused.
	Spectators    int      `json:"spectators"`
	MaxSpectators int      `json:"max_spectators"`
	PlayerList    []Player `json:"player_list"`
	Shareware     bool     `json:"shareware"`
	WSURL         string   `json:"ws_url"`
}

var sha256Re = regexp.MustCompile(`^[0-9a-f]{64}$`)

func (r *Registry) authorized(req *http.Request) bool {
	if r.opts.HeartbeatToken == "" {
		return false
	}
	got := strings.TrimPrefix(req.Header.Get("Authorization"), "Bearer ")
	a, b := sha256.Sum256([]byte(got)), sha256.Sum256([]byte(r.opts.HeartbeatToken))
	return subtle.ConstantTimeCompare(a[:], b[:]) == 1 && strings.HasPrefix(req.Header.Get("Authorization"), "Bearer ")
}

func (r *Registry) handleHeartbeat(w http.ResponseWriter, req *http.Request) {
	if !r.authorized(req) {
		w.Header().Set("WWW-Authenticate", "Bearer")
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	req.Body = http.MaxBytesReader(w, req.Body, 16<<10)
	dec := json.NewDecoder(req.Body)
	dec.DisallowUnknownFields()
	var hb heartbeat
	if err := dec.Decode(&hb); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	u, err := url.Parse(hb.WSURL)
	if !idRe.MatchString(hb.ID) || err != nil || (u.Scheme != "ws" && u.Scheme != "wss") || u.Host == "" ||
		(hb.Game != "d1x" && hb.Game != "d2x") || hb.Players < 0 || hb.MaxPlayers < 0 || len(hb.PlayerList) > 32 ||
		(hb.MissionSHA256 != "" && !sha256Re.MatchString(hb.MissionSHA256)) {
		http.Error(w, "invalid heartbeat", http.StatusBadRequest)
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, owned := r.servers[hb.ID]; owned {
		http.Error(w, "id belongs to a configured server", http.StatusConflict)
		return
	}
	if _, staging := r.lobbies[hb.ID]; staging {
		http.Error(w, "id belongs to a staging lobby", http.StatusConflict)
		return
	}
	if _, exists := r.beats[hb.ID]; !exists && len(r.beats) >= maxHeartbeatServers {
		http.Error(w, "too many registered servers", http.StatusServiceUnavailable)
		return
	}
	s := &Server{
		ID: hb.ID, Name: clean(hb.Name, 64), Game: hb.Game, Mode: clean(hb.Mode, 32), Mission: clean(hb.Mission, 32),
		MissionTitle: clean(hb.MissionTitle, 64), MissionSHA256: hb.MissionSHA256, Level: hb.Level, Players: hb.Players,
		MaxPlayers: hb.MaxPlayers, Shareware: hb.Shareware, WSURL: hb.WSURL, Online: true, Source: "heartbeat",
		UpdatedAt: r.opts.Now(), PlayerList: []Player{}, AllowJoinInProgress: true,
	}
	if s.Name == "" {
		s.Name = s.ID
	}
	for _, p := range hb.PlayerList {
		pp := Player{Slot: p.Slot, Name: clean(p.Name, 32), Team: clean(p.Team, 8), Kills: p.Kills, Deaths: p.Deaths, PingMS: p.PingMS}
		s.PlayerList = append(s.PlayerList, pp)
	}
	if r.opts.MissionSHA != nil && s.MissionSHA256 == "" {
		if sha, ok := r.opts.MissionSHA(s.Mission); ok {
			s.MissionSHA256 = sha
		}
	}
	r.beats[hb.ID] = s
	r.notifyStreamsLocked(hb.ID)
	w.WriteHeader(http.StatusNoContent)
}

// clientIP names the client for rate limiting.
func (r *Registry) clientIP(req *http.Request) string {
	if r.opts.ClientIP != nil {
		return r.opts.ClientIP(req)
	}
	h, _, err := net.SplitHostPort(req.RemoteAddr)
	if err != nil {
		return req.RemoteAddr
	}
	return h
}

// blocked reports whether the gateway-wide ban table refuses this client.
func (r *Registry) blocked(req *http.Request, public bool) bool {
	if r.opts.Bans == nil {
		return false
	}
	addr, _ := netip.ParseAddr(r.clientIP(req))
	ids := []string{}
	if r.opts.Session != nil {
		ids = append(ids, r.opts.Session(req))
	}
	if r.opts.Login != nil {
		if login, ok := r.opts.Login.Verified(req); ok {
			ids = append(ids, login.UserID)
		}
	}
	_, found := r.opts.Bans.MatchAny(addr, ids, public)
	return found
}

// handleAuth exchanges a join password for a single-use, server-scoped token:
// POST /api/servers/{id}/auth with {"password": "..."}.
func (r *Registry) handleAuth(w http.ResponseWriter, req *http.Request) {
	id := req.PathValue("id")
	r.mu.RLock()
	_, known := r.servers[id]
	_, lobby := r.lobbies[id]
	r.mu.RUnlock()
	known = known || lobby
	w.Header().Set("Cache-Control", "no-store")
	if !known {
		writeJSONError(w, http.StatusNotFound, "unknown server")
		return
	}
	if r.blocked(req, !r.Unlisted(id)) {
		writeJSONError(w, http.StatusForbidden, "this address or session is banned from the gateway")
		return
	}
	if r.opts.Login != nil && r.opts.Login.Required(id) && !r.opts.Login.Allowed(req) {
		writeJSONError(w, http.StatusForbidden, "this server requires a verified login")
		return
	}
	req.Body = http.MaxBytesReader(w, req.Body, 1<<10)
	var body struct {
		Password string `json:"password"`
	}
	dec := json.NewDecoder(req.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil {
		writeJSONError(w, http.StatusBadRequest, "bad request")
		return
	}
	tok, err := r.auth.Login(r.clientIP(req), id, body.Password)
	switch {
	case err == nil:
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"token": tok})
	case errors.Is(err, joinauth.ErrRateLimited):
		w.Header().Set("Retry-After", "60")
		writeJSONError(w, http.StatusTooManyRequests, "too many attempts, wait a minute")
	case errors.Is(err, joinauth.ErrNotProtected):
		writeJSONError(w, http.StatusBadRequest, "server does not require a password")
	case errors.Is(err, joinauth.ErrBadPassword):
		writeJSONError(w, http.StatusUnauthorized, "wrong password")
	default:
		log.Printf("registry: auth %s: %v", id, err)
		writeJSONError(w, http.StatusInternalServerError, "internal error")
	}
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}
