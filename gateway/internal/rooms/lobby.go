package rooms

// A staging lobby is a room whose dedicated server has not been started.  Its
// players wait on /ws/lobby/{id} and see each other's roster and chat.  The
// host changes the settings and starts the game; Start spawns the server with
// the final settings and sends every member a "starting" event with a join
// token, so they all enter the match together.
//
// Host actions are HTTP requests carrying X-Host-Token.  The token is returned
// only to the creator, and passes to the next member if the host leaves.  A
// lobby socket may also claim the host role with a first message
// {"type":"auth","host_token":...}.  No event ever carries a host token except
// the host_token event sent to the member who becomes host.

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/netip"
	"strings"
	"time"
	"unicode"

	"github.com/coder/websocket"
	"github.com/dxx-rebirth/dxx-gateway/internal/joinauth"
	"github.com/dxx-rebirth/dxx-gateway/internal/registry"
	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
	"github.com/dxx-rebirth/dxx-gateway/internal/wskeepalive"
)

const (
	callsignMin       = 2
	callsignMax       = 20
	chatMaxRunes      = 200
	chatBurst         = 5 // chat messages per member within chatWindow
	chatWindow        = 10 * time.Second
	chatHistorySize   = 200
	chatPollInterval  = time.Second
	lobbyFrameMax     = 4 << 10
	lobbyWriteTimeout = 10 * time.Second
	memberBuffer      = 32 + 64 // normal queue plus a full engine chat feed
)

// lobby is the staging state of a room: who is waiting, and the settings the
// game starts with.  Every field is guarded by Manager.mu.
type lobby struct {
	req        Request // the settings; Password is never kept, see protected
	v          validated
	protected  bool      // a join password is set; the auth store holds its digest
	hostName   string    // callsign of the host's connection; "" until it joins
	members    []*member // in join order
	teams      lobbyTeams
	everJoined bool // someone joined, so an empty lobby ends at once
	starting   bool // Start was accepted; the roster is frozen
	// postGame marks the lobby that replaces a finished match. Starting the
	// next match spawns a fresh dedicated server with this lobby's roster.
	postGame bool
	summary  *matchSummary
	// live marks the read-only lobby attached to a running dedicated server.
	// It can seat returning pilots before the match phase is known. It becomes
	// the post-game lobby when the match ends. The server keeps its live listing.
	live bool
	// cd is the running start countdown; nil when none runs.
	cd *countdown
	// hostAway is set while the host's socket is gone and its reconnect grace
	// runs: nobody is promoted and the lobby is not removed.  graceGen tells a
	// stale grace timer from the current one.
	hostAway   bool
	graceGen   int
	graceTimer *time.Timer
	// launchers are the identities rostered when the go line was published, so a
	// member who reloads in the spawn window is still remembered by the match.
	launchers []Requester
	// hostClosed is set when the host cancelled the lobby: the other members are
	// told so, and the host (whose window ends itself) gets no event.
	hostClosed bool
}

const presenceCue = "presence"

// presenceLocked posts a passive join/leave line in a staging or post-game
// lobby.  m.mu must be held.
func (m *Manager) presenceLocked(r *room, mem *member, what string) {
	if lb := r.lobby; lb == nil || lb.live || lb.starting {
		return
	}
	m.publishCueLocked(r, "", mem.name+" "+what+" the lobby.", "", presenceCue)
}

// countdown is the gateway-owned 3-2-1 before a start.  stop is closed to cancel it.
type countdown struct {
	stop chan struct{}
}

const countdownIntro = "Game is starting..."

var countdownLines = [...]string{"3", "2", "1", "Prepare for Descent!"}

// matchSummary is the post-game banner: the map that was played and the final
// scoreboard.  It never carries a password or an address.
type matchSummary struct {
	Mission      string         `json:"mission"`
	MissionTitle string         `json:"mission_title"`
	Level        int            `json:"level"`
	LevelCount   int            `json:"-"` // levels in the played mission; names the level in the chat line only when above 1
	Winner       string         `json:"winner,omitempty"`
	Players      []matchScore   `json:"players"`
	TeamScores   *teamScorePair `json:"team_scores,omitempty"`
}

type teamScorePair struct {
	Blue int `json:"blue"`
	Red  int `json:"red"`
}

// matchScore is one final scoreboard row.
type matchScore struct {
	Name   string `json:"name"`
	Slot   int    `json:"slot,omitempty"`
	Team   string `json:"team,omitempty"`
	Kills  int    `json:"kills"`
	Deaths int    `json:"deaths"`
}

// member is one player's socket on a lobby.  Frames for it go through out, and
// its writer drains them onto the WebSocket.
type member struct {
	name    string
	team    string
	host    bool
	addr    netip.Addr // the client's verified address, for gateway bans
	sid     string     // signed browser session ID
	account string     // verified Discord user ID, when signed in
	out     chan frame
	cancel  context.CancelFunc // ends the socket
	chat    *joinauth.Limiter
}

// frame is one JSON event for a member.  last ends the socket after it.
type frame struct {
	data []byte
	last bool
}

// lobbyPatch is the body of PATCH /api/rooms/{id}.  Absent fields keep their value.
type lobbyPatch struct {
	Mission    *string `json:"mission"`
	Level      *int    `json:"level"`
	Mode       *string `json:"mode"`
	KillGoal   *int    `json:"kill_goal"`
	TimeLimit  *int    `json:"time_limit"`
	MaxPlayers *int    `json:"max_players"`
	Password   *string `json:"password"`
	Unlisted   *bool   `json:"unlisted"`
	// AllowJoinInProgress changes whether a newcomer may enter the live match.
	AllowJoinInProgress *bool `json:"allow_join_in_progress"`
	TeamDamage          *bool `json:"team_damage,omitempty"`
	ReactorInvincible   *bool `json:"reactor_invincible,omitempty"`
}

// lobbyState is the roster and settings every member sees.  It never carries a
// host token or a password.
type lobbyState struct {
	Type             string `json:"type"`
	ID               string `json:"id"`
	Name             string `json:"name"`
	Game             string `json:"game"`
	Mode             string `json:"mode"`
	Mission          string `json:"mission"`
	MissionTitle     string `json:"mission_title"`
	Level            int    `json:"level"`
	KillGoal         int    `json:"kill_goal"`
	TimeLimit        int    `json:"time_limit"`
	MaxPlayers       int    `json:"max_players"`
	PasswordRequired bool   `json:"password_required"`
	Unlisted         bool   `json:"unlisted"`
	RequireLogin     bool   `json:"require_login"`
	// AllowJoinInProgress tells the players whether the host admits latecomers
	// once the match is live.
	AllowJoinInProgress bool   `json:"allow_join_in_progress"`
	TeamDamage          bool   `json:"team_damage"`
	ReactorInvincible   bool   `json:"reactor_invincible"`
	InviteURL           string `json:"invite_url,omitempty"`
	// State reports the room phase. The lobby is read-only while the match
	// is starting or playing.
	State           string `json:"state"`
	HeldPlayers     int    `json:"held_players,omitempty"`
	ExpectedPlayers int    `json:"expected_players,omitempty"`
	// PostGame is true for the persistent lobby that replaces a finished
	// match, and Summary is its final scoreboard.
	PostGame bool          `json:"post_game,omitempty"`
	Summary  *matchSummary `json:"summary,omitempty"`
	// Countdown is true while the start countdown runs; HostAway while the host
	// is reconnecting.
	Countdown   bool          `json:"countdown,omitempty"`
	HostAway    bool          `json:"host_away,omitempty"`
	Host        string        `json:"host"`
	Players     []lobbyPlayer `json:"players"`
	AutoBalance *bool         `json:"autoBalance,omitempty"`
}

type lobbyPlayer struct {
	Slot int    `json:"slot"`
	Name string `json:"name"`
	Host bool   `json:"host"`
	Team string `json:"team,omitempty"`
}

// hostMatches reports whether tok is the room's current host token.
func (r *room) hostMatches(tok string) bool {
	d := sha256.Sum256([]byte(tok))
	return tok != "" && subtle.ConstantTimeCompare(d[:], r.hostDigest[:]) == 1
}

// phase names the room's phase as the lobby state event reports it.
func (lb *lobby) phase() string {
	switch {
	case lb.live:
		return "playing"
	case lb.postGame:
		return "postgame"
	}
	return "lobby"
}

var errCountdown = &Error{http.StatusConflict, "the countdown is running"}

var errMatchLive = &Error{http.StatusConflict, "the match is in progress; its settings cannot be changed"}

// liveLobbyLocked returns the room's lobby, opening the read-only lobby of a
// running match when the room has none.  nil means there is no lobby to join:
// the room is unknown, has no server yet, or its server has exited.  m.mu must
// be held.
func (m *Manager) liveLobbyLocked(r *room) *lobby {
	if r == nil {
		return nil
	}
	if r.lobby == nil && r.serverUp() {
		r.lobby = &lobby{req: r.req, v: r.v, protected: m.deps.Auth.Required(r.id), live: true,
			teams: r.matchTeams.clone()}
	}
	return r.lobby
}

// serverUp reports whether the room has a running dedicated server.
func (r *room) serverUp() bool {
	if r.rpc == "" {
		return false
	}
	select {
	case <-r.exited:
		return false
	default:
		return true
	}
}

func (lb *lobby) indexOf(mem *member) int {
	for i, o := range lb.members {
		if o == mem {
			return i
		}
	}
	return -1
}

// remove seats mem out.  Its host role goes with it.
func (lb *lobby) remove(mem *member) {
	if i := lb.indexOf(mem); i >= 0 {
		lb.members = append(lb.members[:i:i], lb.members[i+1:]...)
	}
	if mem.host {
		mem.host = false
		lb.hostName = ""
	}
}

func eventFrame(last bool, v any) frame {
	b, _ := json.Marshal(v)
	return frame{data: b, last: last}
}

func errorFrame(msg string) frame {
	return eventFrame(false, map[string]any{"type": "error", "message": msg})
}

func (m *Manager) lobbyWSURL(id string) string {
	return m.publicURL("/ws/lobby/" + id)
}

// missionTitle names a catalog mission, or the built-in campaign.
func (m *Manager) missionTitle(slug string) string {
	if mi, ok := m.missions[slug]; ok {
		return mi.Title
	}
	return builtinMission
}

// openLobby stages a new room.  The creator already holds the room's host
// token; a passworded lobby also issues a join token for the lobby socket.
func (m *Manager) openLobby(r *room, req Request, v validated, hostTok string) (Response, error) {
	// The listing and the later server share the lobby's id.  The password goes
	// to the auth store as a digest, and the lobby keeps no copy of it.
	if err := m.deps.Auth.SetPassword(r.id, v.password); err != nil {
		m.remove(r)
		return Response{}, err
	}
	level := v.level
	req.Level = &level
	lb := &lobby{req: req, v: v, protected: v.password != ""}
	lb.req.Password, lb.v.password = "", ""
	m.mu.Lock()
	ok := !m.closed && m.rooms[r.id] == r
	if ok {
		r.lobby = lb
		m.syncLobbyLocked(r)
	}
	m.mu.Unlock()
	if !ok {
		m.remove(r)
		return Response{}, errClosed
	}
	resp := Response{ID: r.id, Name: r.name, Game: m.games[v.game].key, WSURL: m.lobbyWSURL(r.id),
		PasswordRequired: lb.protected, Lobby: true, HostToken: hostTok,
		Unlisted: v.unlisted, RequireLogin: v.requireLogin, AllowJoinInProgress: v.allowJoinInProgress, TeamDamage: v.teamDamage, ReactorInvincible: v.reactorInvincible}
	if v.unlisted {
		resp.InviteURL = m.inviteURL(r.id)
	}
	if lb.protected {
		tok, err := m.deps.Auth.Issue(r.id)
		if err != nil {
			m.remove(r)
			return Response{}, err
		}
		resp.Token = tok
	}
	return resp, nil
}

// syncLobbyLocked publishes the lobby to the server browser.  m.mu must be held.
func (m *Manager) syncLobbyLocked(r *room) {
	lb := r.lobby
	if lb.live {
		return // the live server's own polled listing stands
	}
	g := m.games[r.game]
	players := make([]registry.Player, 0, len(lb.members))
	for i, mem := range lb.members {
		players = append(players, registry.Player{Slot: i + 1, Name: mem.name, Team: mem.team})
	}
	s := registry.Server{ID: r.id, Name: r.name, Game: g.key, Mode: lb.v.mode, Mission: lb.v.mission,
		MissionTitle: m.missionTitle(lb.v.mission), Level: lb.v.level, Players: len(lb.members),
		MaxPlayers: lb.v.maxPlayers, PlayerList: players, Shareware: !g.retail, WSURL: m.lobbyWSURL(r.id),
		Unlisted: r.unlisted, RequireLogin: r.requireLogin, UpdatedAt: m.deps.Now(),
		AllowJoinInProgress: lb.v.allowJoinInProgress}
	if mi, ok := m.missions[lb.v.mission]; ok {
		s.MissionSHA256 = mi.SHA256
	}
	var err error
	if lb.postGame {
		err = m.deps.Registry.SetPostGame(s)
	} else {
		err = m.deps.Registry.SetLobby(s)
	}
	if err != nil {
		log.Printf("rooms: %s: list lobby: %v", r.id, err)
	}
}

// lobbyStateLocked builds the roster and settings event.  m.mu must be held.
func (m *Manager) lobbyStateLocked(r *room) lobbyState {
	lb := r.lobby
	st := lobbyState{Type: "state", ID: r.id, Name: r.name, Game: m.games[r.game].key, Mode: lb.req.Mode,
		Mission: lb.v.mission, MissionTitle: m.missionTitle(lb.v.mission), Level: lb.v.level,
		KillGoal: lb.v.killGoal, TimeLimit: lb.v.timeLimit, MaxPlayers: lb.v.maxPlayers,
		PasswordRequired: m.deps.Auth.Required(r.id), Host: lb.hostName, Players: make([]lobbyPlayer, 0, len(lb.members)),
		Unlisted: r.unlisted, RequireLogin: r.requireLogin, AllowJoinInProgress: lb.v.allowJoinInProgress, TeamDamage: lb.v.teamDamage,
		ReactorInvincible: lb.v.reactorInvincible,
		State:             lb.phase(), PostGame: lb.postGame, Summary: lb.summary,
		Countdown: lb.cd != nil, HostAway: lb.hostAway}
	if lb.live && !r.wasLive && r.expectedPlayers > 0 {
		st.State = "starting"
		st.HeldPlayers, st.ExpectedPlayers = r.heldPlayers, r.expectedPlayers
	}
	// Every lobby offers an invite link, listed or not.  Unlisted rooms depend
	// on it, and a post-game room keeps the same link across rounds.
	st.InviteURL = m.inviteURL(r.id)
	if registry.IsTeamMode(lb.v.mode) {
		st.AutoBalance = new(!lb.teams.autoBalanceOff)
	}
	for i, mem := range lb.members {
		st.Players = append(st.Players, lobbyPlayer{Slot: i + 1, Name: mem.name, Host: mem.host, Team: mem.team})
	}
	return st
}

// sendLocked queues a frame for a member.  A member too far behind to keep up
// is cut off; it reconnects and gets the roster again.  m.mu must be held.
func (m *Manager) sendLocked(mem *member, f frame) {
	select {
	case mem.out <- f:
	default:
		mem.cancel()
	}
}

func (m *Manager) broadcastStateLocked(r *room) {
	// A socket can wait in the read-only lobby before this round is resolved.
	// Send the hold or live state once the dedicated server reports it.
	if r.lobby.live && !r.wasLive && r.expectedPlayers == 0 {
		return
	}
	f := eventFrame(false, m.lobbyStateLocked(r))
	for _, mem := range r.lobby.members {
		m.sendLocked(mem, f)
	}
}

// seatedLocked returns the room whose lobby still seats mem, or nil.  m.mu must be held.
func (m *Manager) seatedLocked(id string, mem *member) *room {
	r := m.rooms[id]
	if r == nil || r.lobby == nil || r.lobby.indexOf(mem) < 0 {
		return nil
	}
	return r
}

// hostLobbyLocked finds the lobby named in the path for its host, who must send
// the current X-Host-Token.  m.mu must be held.
func (m *Manager) hostLobbyLocked(req *http.Request) (*room, error) {
	if r := m.rooms[req.PathValue("id")]; r != nil && r.lobby == nil {
		return nil, &Error{http.StatusConflict, "that game has already started"}
	}
	return m.hostRoomLocked(req)
}

// hostRoomLocked finds the room named in the path for its host, whether or not
// it has a lobby at the moment.  m.mu must be held.
func (m *Manager) hostRoomLocked(req *http.Request) (*room, error) {
	r := m.rooms[req.PathValue("id")]
	if r == nil {
		return nil, &Error{http.StatusNotFound, "no such room"}
	}
	if !r.hostMatches(req.Header.Get("X-Host-Token")) {
		return nil, &Error{http.StatusForbidden, "only the lobby host can do that"}
	}
	return r, nil
}

// joinLobby seats mem.  hostToken, when present, makes mem the host.
// exitSettle bounds how long a handshake whose status call failed waits for the
// engine's exit to be recorded.
const exitSettle = time.Second

// errEngineExited asks the caller to resolve the room's exit and seat again.
var errEngineExited = errors.New("the room's engine has exited")

func (m *Manager) joinLobby(id string, mem *member, hostToken string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := m.rooms[id]
	lb := m.liveLobbyLocked(r)
	if lb == nil {
		return &Error{http.StatusNotFound, "no such lobby"}
	}
	if lb.live {
		// Seating is decided under the same lock that records the exit, so a pilot
		// is never seated in the read-only lobby of an engine already gone.
		select {
		case <-r.exited:
			return errEngineExited
		default:
		}
	}
	if lb.starting {
		return &Error{http.StatusConflict, "the game is starting"}
	}
	if len(lb.members) >= lb.v.maxPlayers {
		return &Error{http.StatusConflict, "the lobby is full"}
	}
	for _, o := range lb.members {
		if strings.EqualFold(o.name, mem.name) {
			return &Error{http.StatusConflict, "that callsign is already in this lobby"}
		}
	}
	if hostToken != "" {
		if !r.hostMatches(hostToken) || lb.hostName != "" {
			return &Error{http.StatusForbidden, "that host token is not valid for this lobby"}
		}
		mem.host = true
		lb.hostName = mem.name
		m.hostBackLocked(lb)
	}
	// Published before mem is seated so the live stream skips it; its own
	// chat_history snapshot below carries the line.
	m.presenceLocked(r, mem, "joined")
	if registry.IsTeamMode(lb.v.mode) {
		lb.assignTeam(mem, lb.teamDifference())
	}
	lb.members = append(lb.members, mem)
	lb.everJoined = true
	m.broadcastStateLocked(r)
	// Queue the snapshot under the same lock used to append and broadcast chat.
	m.sendLocked(mem, eventFrame(false, struct {
		Type     string     `json:"type"`
		Messages []chatLine `json:"messages"`
	}{"chat_history", r.chatHistory.snapshot()}))
	m.syncLobbyLocked(r)
	return nil
}

// claimHostLocked makes mem the host when tok is the current host token and no
// connection holds the role.  m.mu must be held.
func (m *Manager) claimHostLocked(r *room, mem *member, tok string) error {
	lb := r.lobby
	if mem.host {
		return nil
	}
	if !r.hostMatches(tok) {
		return &Error{http.StatusForbidden, "that is not the host token for this lobby"}
	}
	if lb.hostName != "" {
		return &Error{http.StatusConflict, "this lobby already has a host"}
	}
	mem.host = true
	lb.hostName = mem.name
	m.hostBackLocked(lb)
	m.broadcastStateLocked(r)
	return nil
}

// hostBackLocked ends the host's reconnect grace: the host token holder is back.
func (m *Manager) hostBackLocked(lb *lobby) {
	lb.hostAway = false
	lb.graceGen++
	if lb.graceTimer != nil {
		lb.graceTimer.Stop()
		lb.graceTimer = nil
	}
}

// hostDroppedLocked starts the reconnect grace after the host's socket ended in
// a staging or post-game lobby.  m.mu must be held.
func (m *Manager) hostDroppedLocked(r *room, lb *lobby) {
	lb.hostAway = true
	lb.graceGen++
	gen := lb.graceGen
	lb.graceTimer = time.AfterFunc(m.hostGrace, func() { m.graceExpired(r, lb, gen) })
}

// graceExpired ends a host's grace the old way: promote the longest-present
// member, or end the lobby when it is empty.
func (m *Manager) graceExpired(r *room, lb *lobby, gen int) {
	m.mu.Lock()
	if m.rooms[r.id] != r || r.lobby != lb || !lb.hostAway || lb.graceGen != gen {
		m.mu.Unlock()
		return
	}
	lb.hostAway = false
	lb.graceTimer = nil
	if len(lb.members) == 0 {
		if lb.postGame {
			r.started = m.deps.Now()
			m.syncLobbyLocked(r)
			m.mu.Unlock()
			return
		}
		m.mu.Unlock()
		m.remove(r)
		return
	}
	m.promoteLocked(r)
	m.broadcastStateLocked(r)
	m.syncLobbyLocked(r)
	m.mu.Unlock()
}

// cancelCountdownLocked stops a running countdown and says why in the chat.
// It reports whether one was running.  m.mu must be held.
func (m *Manager) cancelCountdownLocked(r *room, line string) bool {
	lb := r.lobby
	if lb == nil || lb.cd == nil {
		return false
	}
	close(lb.cd.stop)
	lb.cd = nil
	m.publishChatLocked(r, "", line, "")
	m.broadcastStateLocked(r)
	return true
}

// promoteLocked hands the host role to the member who has been in the lobby
// longest.  It gets a fresh host token over its own socket, and the old one
// stops working.  m.mu must be held.
func (m *Manager) promoteLocked(r *room) {
	lb := r.lobby
	tok, err := randomHex(16)
	if err != nil {
		log.Printf("rooms: %s: promote host: %v", r.id, err)
		return
	}
	next := lb.members[0]
	next.host = true
	lb.hostName = next.name
	r.hostDigest = sha256.Sum256([]byte(tok))
	m.sendLocked(next, eventFrame(false, map[string]any{"type": "host_token", "token": tok}))
}

// leaveLobby seats mem out when its socket ends.  The lobby ends with its last
// member unless the game is starting; the host role passes on otherwise.
func (m *Manager) leaveLobby(id string, mem *member) {
	m.mu.Lock()
	r := m.seatedLocked(id, mem)
	if r == nil {
		m.mu.Unlock()
		return
	}
	lb := r.lobby
	wasHost := mem.host
	lb.remove(mem)
	m.presenceLocked(r, mem, "left")
	if !lb.live && !lb.starting {
		if len(lb.members) == 0 || wasHost {
			m.cancelCountdownLocked(r, "Countdown cancelled.")
		}
		if wasHost {
			// A refresh must not cost the host the lobby or the role.
			m.hostDroppedLocked(r, lb)
			if len(lb.members) == 0 {
				if lb.postGame {
					r.started = m.deps.Now()
					m.syncLobbyLocked(r)
				}
			} else {
				m.broadcastStateLocked(r)
				m.syncLobbyLocked(r)
			}
			m.mu.Unlock()
			return
		}
	}
	if lb.live {
		// Leaving the live lobby (to rejoin the match) hands nothing on: the host
		// token stays with its owner.  The last one out removes the lobby.
		if len(lb.members) == 0 {
			r.lobby = nil
		} else {
			m.broadcastStateLocked(r)
		}
		m.mu.Unlock()
		return
	}
	if len(lb.members) == 0 {
		if lb.postGame {
			// The persistent lobby keeps the room alive: reapOnce removes it
			// once the grace period after the last player leaves expires.
			r.started = m.deps.Now()
			m.syncLobbyLocked(r)
			m.mu.Unlock()
			return
		}
		end := lb.everJoined && !lb.starting && !lb.hostAway
		m.mu.Unlock()
		if end {
			m.remove(r)
		}
		return
	}
	if wasHost {
		m.promoteLocked(r)
	}
	m.broadcastStateLocked(r)
	m.syncLobbyLocked(r)
	m.mu.Unlock()
}

// dropLobby closes every member's socket as its room goes away.  It runs from
// teardown, after the room has left m.rooms.
func (m *Manager) dropLobby(r *room) {
	m.mu.Lock()
	defer m.mu.Unlock()
	lb := r.lobby
	if lb == nil {
		return
	}
	r.lobby = nil
	if lb.cd != nil {
		close(lb.cd.stop)
		lb.cd = nil
	}
	m.hostBackLocked(lb)
	msg := "The lobby was closed."
	if lb.hostClosed {
		msg = "The host ended the lobby."
	}
	f := eventFrame(true, map[string]any{"type": "closed", "message": msg})
	// The host's own window ends itself, so its socket just gets a closing frame
	// that carries no notice.
	hostF := eventFrame(true, map[string]any{"type": "ended"})
	for _, mem := range lb.members {
		if lb.hostClosed && mem.host {
			m.sendLocked(mem, hostF)
			continue
		}
		m.sendLocked(mem, f)
	}
	lb.members = nil
}

// reapLobby removes a server-less lobby (staging or post-game) that nobody is
// in once its grace has passed.  A lobby that someone joined ends when its last member leaves.
func (m *Manager) reapLobby(now time.Time, r *room) {
	m.mu.Lock()
	grace := m.grace
	if r.lobby != nil && r.lobby.postGame {
		grace = m.postGameGrace()
	}
	expired := m.rooms[r.id] == r && r.lobby != nil && !r.lobby.starting && !r.lobby.hostAway && len(r.lobby.members) == 0 && now.Sub(r.started) > grace
	if expired {
		// Detached under the lock that made the decision, so a member joining
		// afterwards cannot be seated in a room that is about to be torn down.
		delete(m.rooms, r.id)
	}
	m.mu.Unlock()
	if expired {
		log.Printf("rooms: reaping unjoined lobby %s", r.id)
		m.teardown(r)
	}
}

// cleanChat keeps the printable characters of a chat line, trimmed and capped.
func cleanChat(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsPrint(r) {
			return r
		}
		return -1
	}, s)
	s = strings.TrimSpace(s)
	if rs := []rune(s); len(rs) > chatMaxRunes {
		s = string(rs[:chatMaxRunes])
	}
	return s
}

// lobbyMessage handles one text message from a member's socket.
func (m *Manager) lobbyMessage(id string, mem *member, data []byte) {
	var msg struct {
		Type      string `json:"type"`
		Text      string `json:"text"`
		HostToken string `json:"host_token"`
	}
	if err := json.Unmarshal(data, &msg); err != nil {
		m.notify(id, mem, "bad message")
		return
	}
	switch msg.Type {
	case "chat":
		m.chat(id, mem, msg.Text)
	case "switch_team":
		m.switchLobbyTeam(id, mem)
	case "move_team":
		m.notify(id, mem, lobbyTeamMoveForbidden)
	case "auth":
		m.mu.Lock()
		defer m.mu.Unlock()
		if r := m.seatedLocked(id, mem); r != nil {
			if err := m.claimHostLocked(r, mem, msg.HostToken); err != nil {
				f := map[string]any{"type": "error", "message": err.Error()}
				var e *Error
				if errors.As(err, &e) && e.Status == http.StatusForbidden {
					f["code"] = "bad_host_token" // the client drops its stale host token
				}
				m.sendLocked(mem, eventFrame(false, f))
			}
		}
	default:
		m.notify(id, mem, "unknown message type")
	}
}

// notify sends an error event to one member, if it is still seated.
func (m *Manager) notify(id string, mem *member, msg string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.seatedLocked(id, mem) != nil {
		m.sendLocked(mem, errorFrame(msg))
	}
}

type chatLine struct {
	TS    int64  `json:"ts"`
	From  string `json:"from"`
	Text  string `json:"text"`
	Badge string `json:"badge"`
	// Cue names the sound a system line asks the client to play.
	Cue string `json:"cue,omitempty"`
	// Spans optionally splits Text into parts, some highlighted; the parts
	// concatenate to Text.
	Spans []chatSpan `json:"spans,omitempty"`
}

type chatSpan struct {
	T     string `json:"t"`
	Hl    bool   `json:"hl,omitempty"`
	Color string `json:"color,omitempty"`
}

// rosterName maps a name the engine reported back to the typed callsign of the
// matching match-roster member (the engine lowercases callsigns), or returns
// the engine's name when nobody matches.  m.mu must be held.
func (r *room) rosterName(engine string) string {
	for _, n := range r.matchNames {
		if strings.EqualFold(n, engine) {
			return n
		}
	}
	return engine
}

// chatHistory is a room's ring of accepted chat lines, guarded by Manager.mu.
type chatHistory struct {
	lines []chatLine
	next  int
}

func (h *chatHistory) snapshot() []chatLine {
	lines := make([]chatLine, 0, len(h.lines))
	lines = append(lines, h.lines[h.next:]...)
	return append(lines, h.lines[:h.next]...)
}

func (m *Manager) publishChatLocked(r *room, from, text, badge string) {
	m.publishCueLocked(r, from, text, badge, "")
}

func (m *Manager) publishCueLocked(r *room, from, text, badge, cue string) {
	m.publishLineLocked(r, chatLine{From: from, Text: text, Badge: badge, Cue: cue})
}

func (m *Manager) publishLineLocked(r *room, line chatLine) {
	line.TS = m.deps.Now().UnixMilli()
	h := &r.chatHistory
	if len(h.lines) < chatHistorySize {
		h.lines = append(h.lines, line)
	} else {
		h.lines[h.next] = line
		h.next = (h.next + 1) % chatHistorySize
	}
	if r.lobby != nil && len(r.lobby.members) > 0 {
		f := eventFrame(false, struct {
			Type string `json:"type"`
			chatLine
		}{"chat", line})
		for _, mem := range r.lobby.members {
			m.sendLocked(mem, f)
		}
	}
}

// chat publishes a rate-limited lobby line and forwards it to the running match.
func (m *Manager) chat(id string, mem *member, text string) {
	clean := cleanChat(text)
	m.mu.Lock()
	r := m.seatedLocked(id, mem)
	if r == nil {
		m.mu.Unlock()
		return
	}
	if clean == "" {
		m.sendLocked(mem, errorFrame("chat message is empty"))
		m.mu.Unlock()
		return
	}
	if !mem.chat.Allow("chat") {
		m.sendLocked(mem, errorFrame("you are sending chat too fast"))
		m.mu.Unlock()
		return
	}
	name := cleanChat(mem.name)
	m.publishChatLocked(r, name, clean, "")
	bridge := r.engineChat
	live := r.lobby.live && r.serverUp()
	m.mu.Unlock()
	if live && bridge != nil {
		go bridge.forward(name, clean)
	}
}

// engineChat belongs to a single dedicated server process.
type engineChat struct {
	ctx    context.Context
	cancel context.CancelFunc
	rpc    *rpcclient.Client
}

func (r *room) stopEngineChatLocked() {
	if r.engineChat != nil {
		r.engineChat.cancel()
		r.engineChat = nil
	}
}

func (b *engineChat) forward(callsign, text string) {
	ctx, cancel := context.WithTimeout(b.ctx, statusTimeout)
	defer cancel()
	if err := b.rpc.Call(ctx, "lobby_say", map[string]string{"callsign": callsign, "text": text}, nil); err != nil && b.ctx.Err() == nil {
		log.Printf("rooms: lobby chat forward: %v", err)
	}
}

type chatFeed struct {
	Seq      int64 `json:"seq"`
	Messages []struct {
		Seq  int64  `json:"seq"`
		From string `json:"from"`
		Text string `json:"text"`
	} `json:"messages"`
}

func (m *Manager) pollEngineChat(r *room, bridge *engineChat) {
	ticker := time.NewTicker(chatPollInterval)
	defer ticker.Stop()
	// A fresh single-session process starts with an empty pilot chat feed.
	// Backfill from zero to capture early pilot chat. lobby_say sends a HUD
	// notice directly and never enters the pilot-only chat_feed.
	var since int64
	for bridge.ctx.Err() == nil {
		ctx, cancel := context.WithTimeout(bridge.ctx, statusTimeout)
		var feed chatFeed
		err := bridge.rpc.Call(ctx, "chat_feed", map[string]int64{"since": since}, &feed)
		cancel()
		if err == nil {
			m.mu.Lock()
			if m.rooms[r.id] != r || r.engineChat != bridge || bridge.ctx.Err() != nil {
				m.mu.Unlock()
				return
			}
			for _, msg := range feed.Messages {
				if msg.Seq <= since {
					continue
				}
				since = msg.Seq
				from, text := cleanChat(msg.From), cleanChat(msg.Text)
				if from != "" && text != "" {
					m.publishChatLocked(r, r.rosterName(from), text, "Game")
				}
			}
			since = max(since, feed.Seq)
			m.mu.Unlock()
		}
		select {
		case <-bridge.ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// writeLobby drains a member's frames onto its socket until the socket ends or
// a last frame has gone out.
func writeLobby(ctx context.Context, c *websocket.Conn, mem *member) {
	for {
		select {
		case <-ctx.Done():
			return
		case f := <-mem.out:
			wctx, cancel := context.WithTimeout(ctx, lobbyWriteTimeout)
			err := c.Write(wctx, websocket.MessageText, f.data)
			cancel()
			if err != nil {
				mem.cancel()
				return
			}
			if f.last {
				_ = c.Close(websocket.StatusNormalClosure, "")
				mem.cancel()
				return
			}
		}
	}
}

// validCallsign: 2 to 20 printable ASCII characters, already trimmed.
func validCallsign(s string) bool {
	return len(s) >= callsignMin && len(s) <= callsignMax && printable(s)
}

// handleLobbyWS serves GET /ws/lobby/{id}?callsign=...&token=...  The token is
// required when the lobby has a password, and is spent here.  X-Host-Token
// makes the connection the host, as the first-message form does.
func (m *Manager) handleLobbyWS(w http.ResponseWriter, req *http.Request) {
	id := req.PathValue("id")
	if !m.deps.Bridge.OriginAllowed(req) {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	name := strings.TrimSpace(req.URL.Query().Get("callsign"))
	if !validCallsign(name) {
		http.Error(w, "callsign must be 2 to 20 printable characters", http.StatusBadRequest)
		return
	}
	sid := ""
	if m.deps.Sessions != nil {
		sid = m.deps.Sessions.Ensure(w, req, m.deps.SecureCookies)
	}
	account := ""
	if m.deps.Login != nil {
		if login, ok := m.deps.Login.Verified(req); ok {
			account = login.UserID
		}
	}
	ip := m.deps.ClientIP(req)
	addr, _ := netip.ParseAddr(ip)
	m.mu.Lock()
	r := m.rooms[id]
	public := r == nil || !r.unlisted
	var ep rpcclient.Endpoint
	var epExited chan struct{} // the exit signal of the very process ep belongs to
	if r != nil && r.rpc != "" && (r.lobby == nil || r.lobby.live) {
		ep, epExited = r.rpc, r.exited
	}
	m.mu.Unlock()
	if r == nil {
		http.Error(w, "no such room", http.StatusNotFound)
		return
	}
	if m.banned(Requester{IP: ip, Session: sid, Account: account}, public) {
		http.Error(w, "this address or session is banned from the gateway", http.StatusForbidden)
		return
	}
	if m.deps.Login != nil && m.deps.Login.Required(id) && !m.deps.Login.Allowed(req) {
		http.Error(w, "this lobby requires a verified login: "+m.deps.Login.LoginURL("/?lobby="+id), http.StatusForbidden)
		return
	}
	if m.deps.Auth.Required(id) && !m.deps.Auth.Consume(id, req.URL.Query().Get("token")) {
		http.Error(w, "join token missing, invalid, expired or already used", http.StatusForbidden)
		return
	}
	// A returning pilot meets the room as it is now: when the match has ended
	// the exit is resolved first, so they land in the post-game lobby.
	m.resolveExit(r)
	// A pilot returning to a running match gets the engine's current phase, so
	// the read-only lobby they open reports play at once.
	if ep != "" && m.reapTarget(m.deps.Now(), r, ep) {
		// The status call failed: an engine that is exiting looks like this, and its
		// exit is recorded a moment later.  Give it that moment before seating.
		select {
		case <-epExited:
			m.resolveExit(r)
		case <-time.After(exitSettle):
		case <-req.Context().Done():
		}
	}
	ctx, cancel := context.WithCancel(req.Context())
	defer cancel()
	mem := &member{name: name, addr: addr, sid: sid, account: account, out: make(chan frame, memberBuffer), cancel: cancel,
		chat: joinauth.NewLimiter(chatBurst, chatWindow, m.deps.Now)}
	err := m.joinLobby(id, mem, req.Header.Get("X-Host-Token"))
	var he *Error
	if errors.Is(err, errEngineExited) || errors.As(err, &he) && he.Status == http.StatusNotFound {
		// The engine may have exited after the checks above (including a status
		// call that failed because it was exiting): resolve the exit and seat
		// the pilot again before refusing them.
		m.resolveExit(r)
		err = m.joinLobby(id, mem, req.Header.Get("X-Host-Token"))
		if errors.Is(err, errEngineExited) {
			err = &Error{http.StatusNotFound, "no such lobby"}
		}
	}
	if err != nil {
		writeError(w, err)
		return
	}
	defer m.leaveLobby(id, mem)
	c, err := websocket.Accept(w, req, &websocket.AcceptOptions{InsecureSkipVerify: true, CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return
	}
	defer c.CloseNow()
	c.SetReadLimit(lobbyFrameMax)
	go writeLobby(ctx, c, mem)
	go wskeepalive.Run(ctx, c)
	for {
		typ, data, err := c.Read(ctx)
		if err != nil {
			return
		}
		if typ != websocket.MessageText {
			_ = c.Close(websocket.StatusUnsupportedData, "text frames only")
			return
		}
		m.lobbyMessage(id, mem, data)
	}
}

// handleLobbyStart: the host starts the game.  The gateway runs a short
// countdown in the lobby chat, then launches: a staging lobby spawns the
// dedicated server; a post-game lobby switches the running server to the next
// round.  Each member is sent the game's address and its own single-use join
// token.  The countdown can be cancelled until its last line.
func (m *Manager) handleLobbyStart(w http.ResponseWriter, req *http.Request) {
	m.mu.Lock()
	r, err := m.hostLobbyLocked(req)
	if err != nil {
		m.mu.Unlock()
		writeError(w, err)
		return
	}
	lb := r.lobby
	switch {
	case lb.live:
		m.mu.Unlock()
		writeError(w, errMatchLive)
		return
	case lb.starting:
		m.mu.Unlock()
		writeError(w, &Error{http.StatusConflict, "the game is already starting"})
		return
	case lb.cd != nil:
		m.mu.Unlock()
		writeError(w, &Error{http.StatusConflict, "the countdown is already running"})
		return
	case lb.hostAway:
		m.mu.Unlock()
		writeError(w, &Error{http.StatusConflict, "the host is reconnecting"})
		return
	case len(lb.members) == 0:
		m.mu.Unlock()
		writeError(w, &Error{http.StatusConflict, "nobody is in the lobby yet"})
		return
	}
	cd := &countdown{stop: make(chan struct{})}
	lb.cd = cd
	step := m.cdStep
	m.publishChatLocked(r, "", countdownIntro, "")
	m.publishCueLocked(r, "", countdownLines[0], "", "countdown")
	m.broadcastStateLocked(r)
	m.mu.Unlock()
	m.launches.Add(1)
	go func() {
		defer m.launches.Done()
		m.runCountdown(r, lb, cd, step)
	}()
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusAccepted)
	_ = json.NewEncoder(w).Encode(map[string]int{"countdown": len(countdownLines) - 1})
}

// runCountdown publishes the remaining lines one step apart and launches after
// the last.  It is the only goroutine of its countdown.
func (m *Manager) runCountdown(r *room, lb *lobby, cd *countdown, step time.Duration) {
	t := time.NewTimer(step)
	defer t.Stop()
	for i := 1; i < len(countdownLines); i++ {
		select {
		case <-cd.stop:
			return
		case <-t.C:
		}
		m.mu.Lock()
		if lb.cd != cd || m.rooms[r.id] != r || r.lobby != lb {
			m.mu.Unlock()
			return
		}
		if i < len(countdownLines)-1 {
			m.publishCueLocked(r, "", countdownLines[i], "", "countdown")
			m.mu.Unlock()
			t.Reset(step)
			continue
		}
		m.publishCueLocked(r, "", countdownLines[i], "", "go")
		lb.cd = nil
		m.freezeRosterLocked(r, lb)
		m.mu.Unlock()
		m.launch(r, lb)
		return
	}
}

// freezeRosterLocked fixes the round's roster: the members present now.  m.mu
// must be held.
func (m *Manager) freezeRosterLocked(r *room, lb *lobby) {
	lb.starting = true
	r.matchTeams = lb.teams.clone()
	if lb.postGame {
		// A later match admits only the pilots who are in this lobby: guests of an
		// earlier match who did not come back have no claim on it.
		r.joinRoster = nil
		r.roster = map[string]time.Time{}
	}
	/* Everyone waiting in the lobby is part of the round's roster, even if
	 * their first game connection completes after the first player spawned. */
	r.startHoldRoster = nil
	lb.launchers = lb.launchers[:0]
	for _, mem := range lb.members {
		r.addJoinRoster(mem.sid, mem.account)
		r.addStartHoldSeat(mem.sid, mem.account)
		lb.launchers = append(lb.launchers, Requester{IP: mem.addr.String(), Session: mem.sid, Account: mem.account})
	}
}

// launch spawns the server for a frozen roster and sends the members their join
// frames.  A failure is reported to the host over the lobby socket.
func (m *Manager) launch(r *room, lb *lobby) {
	v, post := lb.v, lb.postGame
	// The server takes seconds to answer its RPC, so the spawn runs unlocked.
	// Shutdown and the host's own close are the only other ways out of here.
	fail := func(err error) {
		log.Printf("rooms: %s (%s) failed to start: %v", r.id, v.game, err)
		msg := errStart.Msg
		if errors.Is(err, errIncompatible) {
			msg = "that mission does not run with this server's game data"
		}
		m.mu.Lock()
		for _, mem := range lb.members {
			if mem.host {
				m.sendLocked(mem, errorFrame(msg))
			}
		}
		m.mu.Unlock()
		if post {
			// A post-game lobby outlives a failed Start: the host may try again.
			m.stopServer(r)
			m.mu.Lock()
			if m.rooms[r.id] == r && r.lobby == lb {
				lb.starting = false
				m.broadcastStateLocked(r)
				m.syncLobbyLocked(r)
			}
			m.mu.Unlock()
		} else {
			m.remove(r)
		}
	}
	if err := m.spawn(context.Background(), r, v); err != nil {
		fail(err)
		return
	}
	if m.beforeCommit != nil {
		m.beforeCommit(r)
	}
	m.mu.Lock()
	if m.rooms[r.id] != r || r.lobby == nil {
		m.mu.Unlock()
		m.remove(r)
		return
	}
	select {
	case <-r.exited:
		// The engine died while spawn was publishing it.  The exit is checked under
		// the lock that commits the live room, so a dead process is never announced.
		m.mu.Unlock()
		fail(errors.New("process exited before the start was acknowledged"))
		return
	default:
	}
	lb = r.lobby
	// The server is committed: from here the browser lists it, not the lobby.
	m.deps.Registry.UnlistLobby(r.id)
	if m.afterUnlist != nil {
		m.afterUnlist(r)
	}
	select {
	case <-r.exited:
		// The engine died while the listing was being withdrawn (the registry may
		// have made this wait).  Nothing was announced yet: restore the lobby.
		m.mu.Unlock()
		fail(errors.New("process exited at the registry publication"))
		return
	default:
	}
	r.lobby = nil
	r.startTeamPlacementLocked(v.mode)
	// The startup grace runs from the moment the server is up: the members have
	// yet to load the game and join it, and a lobby that stood long must not
	// have its new server reaped as empty.
	r.started = m.deps.Now()
	wsURL := m.wsURL(r.id)
	// Every rostered player is now part of the match, even when join-in-progress
	// is off, including one who reloaded in the spawn window: their browser
	// identity may reclaim the slot.
	for _, who := range lb.launchers {
		m.rememberRosterLocked(r, who)
	}
	r.matchNames = r.matchNames[:0]
	for _, mem := range lb.members {
		r.matchNames = append(r.matchNames, mem.name)
	}
	for _, mem := range lb.members {
		token := m.joinTokenLocked(r.id, lb, mem)
		m.sendLocked(mem, eventFrame(true, map[string]any{"type": "starting", "ws_url": wsURL, "token": token}))
	}
	lb.members = nil
	m.mu.Unlock()
}

// joinTokenLocked issues a member's single-use join token for a protected
// room, or "" when no password is set.  m.mu must be held.
func (m *Manager) joinTokenLocked(id string, lb *lobby, mem *member) string {
	if !lb.protected {
		return ""
	}
	tok, err := m.deps.Auth.Issue(id)
	if err != nil {
		log.Printf("rooms: %s: join token for %s: %v", id, mem.name, err)
		m.sendLocked(mem, eventFrame(true, map[string]any{"type": "closed", "message": "The game started, but your join token could not be issued."}))
		return ""
	}
	return tok
}

// handleLobbyPatch: the host changes the map, level, mode, rules or password
// before starting.  The reply is the lobby as it now stands.
func (m *Manager) handleLobbyPatch(w http.ResponseWriter, req *http.Request) {
	var p lobbyPatch
	if err := decodeBody(w, req, &p); err != nil {
		writeError(w, err)
		return
	}
	m.mu.Lock()
	r, err := m.hostLobbyLocked(req)
	if err == nil {
		err = m.patchLobbyLocked(r, p)
	}
	var st lobbyState
	if err == nil {
		st = m.lobbyStateLocked(r)
	}
	m.mu.Unlock()
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, st)
}

func (m *Manager) patchLobbyLocked(r *room, p lobbyPatch) error {
	lb := r.lobby
	if lb.live {
		return errMatchLive
	}
	if lb.starting {
		return &Error{http.StatusConflict, "the game is starting"}
	}
	if lb.cd != nil {
		return errCountdown
	}
	next := lb.req
	if p.Mission != nil {
		next.Mission = *p.Mission
		if p.Level == nil {
			one := 1
			next.Level = &one // a new map starts at its first level
		}
	}
	if p.Level != nil {
		next.Level = p.Level
	}
	if p.Mode != nil {
		next.Mode = *p.Mode
	}
	if p.KillGoal != nil {
		next.KillGoal = *p.KillGoal
	}
	if p.TimeLimit != nil {
		next.TimeLimit = *p.TimeLimit
	}
	if p.MaxPlayers != nil {
		next.MaxPlayers = *p.MaxPlayers
	}
	if p.Unlisted != nil {
		next.Unlisted = *p.Unlisted
	}
	if p.AllowJoinInProgress != nil {
		next.AllowJoinInProgress = p.AllowJoinInProgress
	}
	if p.TeamDamage != nil {
		next.TeamDamage = p.TeamDamage
	}
	if p.ReactorInvincible != nil {
		next.ReactorInvincible = p.ReactorInvincible
	}
	if p.Password != nil && (len(*p.Password) > maxPasswordLen || !printable(*p.Password)) {
		return invalid("password must be up to %d printable characters", maxPasswordLen)
	}
	v, err := m.validate(next)
	if err != nil {
		return err
	}
	if v.maxPlayers < len(lb.members) {
		return &Error{http.StatusConflict, "more players are in the lobby than that"}
	}
	if p.Password != nil {
		if err := m.deps.Auth.SetPassword(r.id, *p.Password); err != nil {
			return err
		}
		lb.protected = *p.Password != ""
	}
	lb.updateTeamMode(v.mode)
	lb.req, lb.v = next, v
	r.unlisted = v.unlisted
	r.allowJoinInProgress = v.allowJoinInProgress
	r.req, r.v = next, v
	r.req.Password = ""
	level := v.level
	lb.req.Level = &level
	r.req.Level = &level
	m.broadcastStateLocked(r)
	m.syncLobbyLocked(r)
	return nil
}

// handleLobbyKick: the host removes a player.  The host cannot be kicked.
func (m *Manager) handleLobbyKick(w http.ResponseWriter, req *http.Request) {
	var body struct {
		Callsign string `json:"callsign"`
	}
	if err := decodeBody(w, req, &body); err != nil {
		writeError(w, err)
		return
	}
	m.mu.Lock()
	r, err := m.hostLobbyLocked(req)
	var emptied bool
	if err == nil {
		emptied, err = m.kickLocked(r, body.Callsign)
	}
	m.mu.Unlock()
	if err != nil {
		writeError(w, err)
		return
	}
	if emptied {
		m.remove(r)
	}
	writeJSON(w, map[string]bool{"kicked": true})
}

// kickLocked removes the named member and reports whether the lobby is now empty.
func (m *Manager) kickLocked(r *room, name string) (bool, error) {
	lb := r.lobby
	if lb.live {
		return false, errMatchLive // removing a pilot must not end the running match
	}
	if lb.starting {
		return false, &Error{http.StatusConflict, "the game is starting"}
	}
	if lb.cd != nil {
		return false, errCountdown
	}
	var target *member
	for _, mem := range lb.members {
		if mem.name == name {
			target = mem
		}
	}
	if target == nil {
		return false, &Error{http.StatusNotFound, "no player by that callsign is in this lobby"}
	}
	if target.host {
		return false, &Error{http.StatusBadRequest, "the host cannot be kicked"}
	}
	lb.remove(target)
	m.presenceLocked(r, target, "left")
	m.sendLocked(target, eventFrame(true, map[string]any{"type": "kicked", "message": "The host kicked you from the lobby."}))
	m.broadcastStateLocked(r)
	m.syncLobbyLocked(r)
	return len(lb.members) == 0, nil
}

// handleLobbyClose: the host cancels the lobby before it starts.
func (m *Manager) handleLobbyClose(w http.ResponseWriter, req *http.Request) {
	m.mu.Lock()
	r, err := m.hostLobbyLocked(req)
	if err == nil && r.lobby.live {
		err = errMatchLive // closing would end the running match for everyone
	} else if err == nil && r.lobby.starting {
		err = &Error{http.StatusConflict, "the game is starting"}
	}
	if err == nil {
		r.lobby.hostClosed = true
	}
	m.mu.Unlock()
	if err != nil {
		writeError(w, err)
		return
	}
	m.remove(r)
	writeJSON(w, map[string]bool{"closed": true})
}

// handleLobbyCancel: the host cancels the running start countdown.
func (m *Manager) handleLobbyCancel(w http.ResponseWriter, req *http.Request) {
	m.mu.Lock()
	r, err := m.hostLobbyLocked(req)
	if err == nil && !m.cancelCountdownLocked(r, "Countdown cancelled by the host.") {
		err = &Error{http.StatusConflict, "no countdown is running"}
	}
	m.mu.Unlock()
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, map[string]bool{"cancelled": true})
}

// handleHostJoinToken serves POST /api/rooms/{id}/host-token.  The current
// X-Host-Token stands in for the join password: it returns a single-use lobby
// token so a returning host can re-enter a protected lobby without retyping it.
// Guests still go through /api/servers/{id}/auth.  An unprotected lobby needs no
// token, so the reply carries an empty one.
func (m *Manager) handleHostJoinToken(w http.ResponseWriter, req *http.Request) {
	m.mu.Lock()
	r, err := m.hostRoomLocked(req)
	m.mu.Unlock()
	if err != nil {
		writeError(w, err)
		return
	}
	tok := ""
	if m.deps.Auth.Required(r.id) {
		if !m.hostJoin.Allow(r.id) {
			writeError(w, errHostTx)
			return
		}
		if tok, err = m.deps.Auth.Issue(r.id); err != nil {
			writeError(w, err)
			return
		}
	}
	writeJSON(w, map[string]string{"token": tok})
}

// decodeBody reads a small JSON request body that must hold only known fields.
func decodeBody(w http.ResponseWriter, req *http.Request, v any) error {
	req.Body = http.MaxBytesReader(w, req.Body, maxRequestBytes)
	dec := json.NewDecoder(req.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return invalid("bad request body")
	}
	return nil
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(v)
}
