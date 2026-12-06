// Package registry maintains the server browser: it polls configured
// dxx-dedicated JSON-RPC sockets, accepts authenticated heartbeats from
// additional servers, and serves GET /api/servers and GET /api/ping.
package registry

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
)

// ServerConfig describes one statically configured dxx-dedicated.
type ServerConfig struct {
	ID        string             `json:"id"`
	Game      string             `json:"game"` // "d1x" or "d2x"; learned from status if empty
	Name      string             `json:"name"`
	RPC       rpcclient.Endpoint `json:"rpc"`              // JSON-RPC admin socket
	IPC       rpcclient.Endpoint `json:"ipc"`              // gateway IPC socket (used by the bridge)
	Shareware bool               `json:"shareware"`        // runs shareware data
	WSURL     string             `json:"ws_url,omitempty"` // overrides PublicWSBase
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

// Server is one entry of GET /api/servers.
type Server struct {
	ID            string    `json:"id"`
	Name          string    `json:"name"`
	Game          string    `json:"game"`
	Mode          string    `json:"mode"`
	State         string    `json:"state,omitempty"`
	Mission       string    `json:"mission"`
	MissionTitle  string    `json:"mission_title"`
	MissionSHA256 string    `json:"mission_sha256,omitempty"`
	Level         int       `json:"level"`
	Players       int       `json:"players"`
	MaxPlayers    int       `json:"max_players"`
	PlayerList    []Player  `json:"player_list"`
	PingMS        int       `json:"ping_ms"` // gateway -> server RPC round trip
	Shareware     bool      `json:"shareware"`
	WSURL         string    `json:"ws_url"`
	Online        bool      `json:"online"`
	UptimeSec     int64     `json:"uptime_sec,omitempty"`
	Source        string    `json:"source"` // "poll" or "heartbeat"
	UpdatedAt     time.Time `json:"updated_at"`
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
}

const maxHeartbeatServers = 64

var idRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

// Registry is the server browser state.
type Registry struct {
	opts    Options
	callers map[string]Caller

	mu     sync.RWMutex
	polled map[string]*Server
	beats  map[string]*Server
	static map[string]bool
}

// New builds a registry.  Static server ids must be unique and well formed.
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
	r := &Registry{opts: o, callers: map[string]Caller{}, polled: map[string]*Server{}, beats: map[string]*Server{}, static: map[string]bool{}}
	for _, s := range o.Servers {
		r.static[s.ID] = true
		r.callers[s.ID] = o.NewCaller(s.RPC)
	}
	return r
}

// Register mounts the browser API on mux.
func (r *Registry) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/servers", r.handleServers)
	mux.HandleFunc("GET /api/ping", r.handlePing)
	mux.HandleFunc("POST /api/heartbeat", r.handleHeartbeat)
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

// PollOnce queries every configured server concurrently.
func (r *Registry) PollOnce(ctx context.Context) {
	var wg sync.WaitGroup
	for _, cfg := range r.opts.Servers {
		wg.Add(1)
		go func(cfg ServerConfig) {
			defer wg.Done()
			s := r.poll(ctx, cfg)
			r.mu.Lock()
			r.polled[cfg.ID] = s
			r.mu.Unlock()
		}(cfg)
	}
	wg.Wait()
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

func (r *Registry) poll(ctx context.Context, cfg ServerConfig) *Server {
	now := r.opts.Now()
	out := &Server{ID: cfg.ID, Name: cfg.Name, Game: cfg.Game, Shareware: cfg.Shareware, WSURL: r.wsURL(cfg), Source: "poll", UpdatedAt: now, PlayerList: []Player{}}
	c := r.callers[cfg.ID]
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

// Servers returns the current list: static servers (always present) followed
// by live heartbeat servers, sorted by id within each group.
func (r *Registry) Servers() []Server {
	now := r.opts.Now()
	r.mu.Lock()
	for id, s := range r.beats {
		if now.Sub(s.UpdatedAt) > r.opts.HeartbeatTTL {
			delete(r.beats, id)
		}
	}
	r.mu.Unlock()
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]Server, 0, len(r.polled)+len(r.beats))
	for _, cfg := range r.opts.Servers {
		if s := r.polled[cfg.ID]; s != nil {
			out = append(out, *s)
		}
	}
	var extra []Server
	for _, s := range r.beats {
		extra = append(extra, *s)
	}
	sort.Slice(extra, func(i, j int) bool { return extra[i].ID < extra[j].ID })
	return append(out, extra...)
}

func (r *Registry) handleServers(w http.ResponseWriter, req *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"servers": r.Servers(), "now": r.opts.Now().UnixMilli()})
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
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Game          string   `json:"game"`
	Mode          string   `json:"mode"`
	Mission       string   `json:"mission"`
	MissionTitle  string   `json:"mission_title"`
	MissionSHA256 string   `json:"mission_sha256"`
	Level         int      `json:"level"`
	Players       int      `json:"players"`
	MaxPlayers    int      `json:"max_players"`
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
	if r.static[hb.ID] {
		http.Error(w, "id belongs to a configured server", http.StatusConflict)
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
		UpdatedAt: r.opts.Now(), PlayerList: []Player{},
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
	w.WriteHeader(http.StatusNoContent)
}
