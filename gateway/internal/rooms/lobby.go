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
)

const (
	callsignMin       = 2
	callsignMax       = 20
	chatMaxRunes      = 200
	chatBurst         = 5 // chat messages per member within chatWindow
	chatWindow        = 10 * time.Second
	lobbyFrameMax     = 4 << 10
	lobbyWriteTimeout = 10 * time.Second
	memberBuffer      = 32 // frames queued for a member before it is dropped as too slow
)

// lobby is the staging state of a room: who is waiting, and the settings the
// game starts with.  Every field is guarded by Manager.mu.
type lobby struct {
	req        Request // the settings; Password is never kept, see protected
	v          validated
	protected  bool      // a join password is set; the auth store holds its digest
	hostName   string    // callsign of the host's connection; "" until it joins
	members    []*member // in join order
	everJoined bool      // someone joined, so an empty lobby ends at once
	starting   bool      // Start was accepted; the roster is frozen
	// postGame marks the lobby that replaces a finished match.  Its dedicated
	// server is still running; starting it switches that server to the next
	// round instead of spawning a new one.
	postGame bool
	summary  *matchSummary
	// live marks the read-only lobby of a running match.  Its members are
	// pilots who left the game window; nothing about the match can be changed
	// from it, and it becomes the post-game lobby when the match ends.  It is
	// never listed: the polled live server is the room's listing.
	live bool
}

// matchSummary is the post-game banner: the map that was played and the final
// scoreboard.  It never carries a password or an address.
type matchSummary struct {
	Mission      string       `json:"mission"`
	MissionTitle string       `json:"mission_title"`
	Level        int          `json:"level"`
	Winner       string       `json:"winner,omitempty"`
	Players      []matchScore `json:"players"`
}

// matchScore is one final scoreboard row.
type matchScore struct {
	Name   string `json:"name"`
	Team   string `json:"team,omitempty"`
	Kills  int    `json:"kills"`
	Deaths int    `json:"deaths"`
}

// member is one player's socket on a lobby.  Frames for it go through out, and
// its writer drains them onto the WebSocket.
type member struct {
	name    string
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
	InviteURL           string `json:"invite_url,omitempty"`
	// State is the room's phase: "lobby" before the match, "playing" while it
	// runs (the lobby is read-only) and "postgame" once it has ended.
	State string `json:"state"`
	// PostGame is true for the persistent lobby that replaces a finished
	// match, and Summary is its final scoreboard.
	PostGame bool          `json:"post_game,omitempty"`
	Summary  *matchSummary `json:"summary,omitempty"`
	Host     string        `json:"host"`
	Players  []lobbyPlayer `json:"players"`
}

type lobbyPlayer struct {
	Slot int    `json:"slot"`
	Name string `json:"name"`
	Host bool   `json:"host"`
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

var errMatchLive = &Error{http.StatusConflict, "the match is in progress; its settings cannot be changed"}

// liveLobbyLocked returns the room's lobby, opening the read-only lobby of a
// running match when the room has none.  nil means there is no lobby to join:
// the room is unknown, has no server yet, or its server has exited.  m.mu must
// be held.
func (m *Manager) liveLobbyLocked(r *room) *lobby {
	if r == nil {
		return nil
	}
	if r.lobby == nil && m.matchRunningLocked(r) {
		r.lobby = &lobby{req: r.req, v: r.v, protected: m.deps.Auth.Required(r.id), live: true}
	}
	return r.lobby
}

// matchRunningLocked reports whether the room's match is under way: its server
// runs and has reached play, as seen by the reaper or the registry's polled
// state.  A server that is still waiting_for_players has no match to rejoin,
// so process liveness alone never makes a room "playing".  m.mu must be held.
func (m *Manager) matchRunningLocked(r *room) bool {
	if !r.serverUp() {
		return false
	}
	if r.wasLive {
		return true
	}
	if m.deps.Registry != nil {
		if s, ok := m.deps.Registry.Get(r.id); ok {
			return s.Online && (s.State == "playing" || s.State == "intermission")
		}
	}
	return false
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
		Unlisted: v.unlisted, RequireLogin: v.requireLogin, AllowJoinInProgress: v.allowJoinInProgress}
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
		players = append(players, registry.Player{Slot: i + 1, Name: mem.name})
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
		Unlisted: r.unlisted, RequireLogin: r.requireLogin, AllowJoinInProgress: lb.v.allowJoinInProgress,
		State: lb.phase(), PostGame: lb.postGame, Summary: lb.summary}
	// Every lobby offers an invite link, listed or not.  Unlisted rooms depend
	// on it, and a post-game room keeps the same link across rounds.
	st.InviteURL = m.inviteURL(r.id)
	for i, mem := range lb.members {
		st.Players = append(st.Players, lobbyPlayer{Slot: i + 1, Name: mem.name, Host: mem.host})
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
func (m *Manager) joinLobby(id string, mem *member, hostToken string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := m.rooms[id]
	lb := m.liveLobbyLocked(r)
	if lb == nil {
		return &Error{http.StatusNotFound, "no such lobby"}
	}
	if lb.starting {
		return &Error{http.StatusConflict, "the game is starting"}
	}
	if len(lb.members) >= lb.v.maxPlayers {
		return &Error{http.StatusConflict, "the lobby is full"}
	}
	for _, o := range lb.members {
		if o.name == mem.name {
			return &Error{http.StatusConflict, "that callsign is already in this lobby"}
		}
	}
	if hostToken != "" {
		if !r.hostMatches(hostToken) || lb.hostName != "" {
			return &Error{http.StatusForbidden, "that host token is not valid for this lobby"}
		}
		mem.host = true
		lb.hostName = mem.name
	}
	lb.members = append(lb.members, mem)
	lb.everJoined = true
	m.broadcastStateLocked(r)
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
	m.broadcastStateLocked(r)
	return nil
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
		end := lb.everJoined && !lb.starting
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
	f := eventFrame(true, map[string]any{"type": "closed", "message": "The lobby was closed."})
	for _, mem := range lb.members {
		m.sendLocked(mem, f)
	}
	lb.members = nil
}

// reapLobby removes a staging lobby that nobody joined within the startup
// grace.  A lobby that someone joined ends when its last member leaves.
func (m *Manager) reapLobby(now time.Time, r *room) {
	m.mu.Lock()
	expired := m.rooms[r.id] == r && r.lobby != nil && !r.lobby.starting && len(r.lobby.members) == 0 && now.Sub(r.started) > m.grace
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

// chat relays a sanitized, rate-limited chat line to everyone in the lobby,
// and, while the room is between rounds, forwards it into the live match's HUD
// chat as "[Lobby] <callsign>: ...".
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
	name := mem.name
	f := eventFrame(false, map[string]any{"type": "chat", "from": name, "text": clean})
	for _, o := range r.lobby.members {
		m.sendLocked(o, f)
	}
	post, ep := r.lobby.postGame, r.rpc
	m.mu.Unlock()
	if post && ep != "" {
		// The RPC has its own deadline; a slow server must not stall the
		// lobby's read loop, so it runs on its own goroutine.
		go m.forwardLobbyChat(ep, name, clean)
	}
}

// forwardLobbyChat shows a lobby line in the live match's HUD chat.
func (m *Manager) forwardLobbyChat(ep rpcclient.Endpoint, callsign, text string) {
	ctx, cancel := context.WithTimeout(context.Background(), statusTimeout)
	defer cancel()
	var out json.RawMessage
	if err := rpcclient.New(ep).Call(ctx, "lobby_say", map[string]any{"callsign": callsign, "text": text}, &out); err != nil {
		log.Printf("rooms: lobby chat forward: %v", err)
	}
}

// seedChatSeq records the engine's current in-game chat cursor as the lobby
// opens, so only chat sent after that point is bridged.
func (m *Manager) seedChatSeq(r *room) {
	m.mu.Lock()
	ep := r.rpc
	m.mu.Unlock()
	if ep == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), statusTimeout)
	defer cancel()
	var feed chatFeed
	if err := rpcclient.New(ep).Call(ctx, "chat_feed", map[string]any{"since": 0}, &feed); err != nil {
		return
	}
	m.mu.Lock()
	if m.rooms[r.id] == r {
		r.chatSeq = feed.Seq
	}
	m.mu.Unlock()
}

// chatFeed is the reply to the dedicated server's chat_feed RPC.
type chatFeed struct {
	Seq      int64 `json:"seq"`
	Messages []struct {
		Seq  int64  `json:"seq"`
		From string `json:"from"`
		Text string `json:"text"`
	} `json:"messages"`
}

// relayIngameChat streams in-game chat into a post-game lobby, badged so it is
// clear the line came from the live match.  The engine sanitizes and rate-limits
// its own chat; this bounds the text again at the gateway.
func (m *Manager) relayIngameChat(r *room, ep rpcclient.Endpoint) {
	m.mu.Lock()
	if m.rooms[r.id] != r || r.lobby == nil || !r.lobby.postGame {
		m.mu.Unlock()
		return
	}
	since := r.chatSeq
	m.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), statusTimeout)
	defer cancel()
	var feed chatFeed
	if err := rpcclient.New(ep).Call(ctx, "chat_feed", map[string]any{"since": since}, &feed); err != nil {
		return
	}
	if len(feed.Messages) == 0 && feed.Seq <= since {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.rooms[r.id] != r || r.lobby == nil || !r.lobby.postGame {
		return
	}
	if feed.Seq > r.chatSeq {
		r.chatSeq = feed.Seq
	}
	for _, msg := range feed.Messages {
		text := cleanChat(msg.Text)
		from := cleanChat(msg.From)
		if text == "" || from == "" {
			continue
		}
		f := eventFrame(false, map[string]any{"type": "chat", "from": from, "text": text,
			"badge": "In-Game", "origin": "ingame"})
		for _, mem := range r.lobby.members {
			m.sendLocked(mem, f)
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

// resolveLobbyRoom reports whether the room's lobby can be entered, and whether
// the room is public.  A returning player may arrive before either poller saw a
// short round play or end, so the room's phase is resolved first: a round that
// ran is offered as the post-game lobby instead of a 404 (or a host-token 409)
// the next reap would contradict.  A server that never saw a player stays closed
// to the lobby.  Shared by the lobby socket and the host-token exchange.
func (m *Manager) resolveLobbyRoom(id string) (r *room, open, public bool) {
	check := func() {
		r = m.rooms[id]
		open = r != nil && (r.lobby != nil && !r.lobby.starting || r.lobby == nil && m.matchRunningLocked(r))
		public = r == nil || !r.unlisted
	}
	m.mu.Lock()
	check()
	var rpc rpcclient.Endpoint
	resolve := !open && r != nil && r.lobby == nil && r.serverUp() && (r.freshRound || r.laterRound)
	if resolve {
		rpc = r.rpc
	}
	target := r
	m.mu.Unlock()
	if resolve {
		m.reapResolve(m.deps.Now(), target, rpc, true)
		m.mu.Lock()
		check()
		m.mu.Unlock()
	}
	return r, open, public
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
	addr, _ := netip.ParseAddr(m.deps.ClientIP(req))
	_, open, public := m.resolveLobbyRoom(id)
	if !open {
		http.Error(w, "no such lobby, or the game has started", http.StatusNotFound)
		return
	}
	if m.banned(Requester{IP: m.deps.ClientIP(req), Session: sid, Account: account}, public) {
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
	ctx, cancel := context.WithCancel(req.Context())
	defer cancel()
	mem := &member{name: name, addr: addr, sid: sid, account: account, out: make(chan frame, memberBuffer), cancel: cancel,
		chat: joinauth.NewLimiter(chatBurst, chatWindow, m.deps.Now)}
	if err := m.joinLobby(id, mem, req.Header.Get("X-Host-Token")); err != nil {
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

// handleLobbyStart: the host starts the game.  A staging lobby spawns the
// dedicated server; a post-game lobby switches the running server to the next
// round.  Each member is sent the game's address and its own single-use join
// token.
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
	case len(lb.members) == 0:
		m.mu.Unlock()
		writeError(w, &Error{http.StatusConflict, "nobody is in the lobby yet"})
		return
	}
	v := lb.v
	if lb.postGame {
		/* The waiting players are part of the next round's roster even if
		 * their game connection completes after the first player spawned. */
		for _, mem := range lb.members {
			r.addJoinRoster(mem.sid, mem.account)
		}
		lb.starting = true
		game, ep := r.game, r.rpc
		m.mu.Unlock()
		// The switch_map RPC takes a moment; the lobby must not be held locked.
		if err := m.switchLiveRound(req.Context(), ep, game, v); err != nil {
			m.mu.Lock()
			if m.rooms[r.id] == r && r.lobby == lb {
				lb.starting = false
			}
			m.mu.Unlock()
			writeError(w, &Error{http.StatusBadGateway, "the server refused the next round: " + err.Error()})
			return
		}
		m.mu.Lock()
		if m.rooms[r.id] != r || r.lobby != lb {
			m.mu.Unlock()
			m.remove(r)
			writeError(w, errClosed)
			return
		}
		// The post-game override listing goes; the polled live server returns.
		m.deps.Registry.UnlistLobby(r.id)
		r.lobby = nil
		r.started = m.deps.Now()
		r.wasLive = false
		// The server stays up across rounds and its ever-occupied latch never
		// clears, so this round cannot be judged by that latch.
		r.freshRound = false
		r.laterRound = true
		r.roundStarting = true
		r.roundGen++
		r.occupied = false
		wsURL := m.wsURL(r.id)
		for _, mem := range lb.members {
			m.rememberRosterLocked(r, Requester{IP: mem.addr.String(), Session: mem.sid, Account: mem.account})
			token := m.joinTokenLocked(r.id, lb, mem)
			m.sendLocked(mem, eventFrame(true, map[string]any{"type": "starting", "ws_url": wsURL, "token": token}))
		}
		lb.members = nil
		m.mu.Unlock()
		writeJSON(w, map[string]string{"id": r.id, "ws_url": wsURL})
		return
	}
	lb.starting = true
	/* Everyone waiting in the lobby is part of the round's roster, even if
	 * their first game connection completes after the first player spawned. */
	for _, mem := range lb.members {
		r.addJoinRoster(mem.sid, mem.account)
	}
	m.mu.Unlock()
	// The server takes seconds to answer its RPC, so the spawn runs unlocked.
	// Shutdown and the host's own close are the only other ways out of here.
	if err := m.spawn(context.WithoutCancel(req.Context()), r, v); err != nil {
		log.Printf("rooms: %s (%s) failed to start: %v", r.id, v.game, err)
		m.remove(r)
		if errors.Is(err, errIncompatible) {
			writeError(w, &Error{http.StatusUnprocessableEntity, "that mission does not run with this server's game data"})
		} else {
			writeError(w, errStart)
		}
		return
	}
	m.mu.Lock()
	if m.rooms[r.id] != r || r.lobby == nil {
		m.mu.Unlock()
		m.remove(r)
		writeError(w, errClosed)
		return
	}
	lb = r.lobby
	r.lobby = nil
	// The startup grace runs from the moment the server is up: the members have
	// yet to load the game and join it, and a lobby that stood long must not
	// have its new server reaped as empty.
	r.started = m.deps.Now()
	r.wasLive = false
	r.freshRound = !r.occupied
	wsURL := m.wsURL(r.id)
	for _, mem := range lb.members {
		// Every waiting player is now part of the match, even when
		// join-in-progress is off: their browser identity may reclaim the
		// slot after a disconnect.
		m.rememberRosterLocked(r, Requester{IP: mem.addr.String(), Session: mem.sid, Account: mem.account})
		token := m.joinTokenLocked(r.id, lb, mem)
		m.sendLocked(mem, eventFrame(true, map[string]any{"type": "starting", "ws_url": wsURL, "token": token}))
	}
	lb.members = nil
	m.mu.Unlock()
	writeJSON(w, map[string]string{"id": r.id, "ws_url": wsURL})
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

// switchLiveRound points the running dedicated server at the lobby's next
// map, level, mode and rules.
func (m *Manager) switchLiveRound(ctx context.Context, ep rpcclient.Endpoint, game string, v validated) error {
	ctx, cancel := context.WithTimeout(ctx, statusTimeout)
	defer cancel()
	client := rpcclient.New(ep)
	params := map[string]any{"slug": m.engineMissionSlug(game, v.mission), "level": v.level, "mode": v.mode}
	var out json.RawMessage
	if err := client.Call(ctx, "switch_map", params, &out); err != nil {
		return err
	}
	patch := map[string]any{
		"kill_goal":              v.killGoal,
		"playtime_seconds":       v.timeLimit * 60,
		"max_players":            v.maxPlayers,
		"allow_join_in_progress": v.allowJoinInProgress,
	}
	return client.Call(ctx, "set_rules", map[string]any{"patch": patch}, &out)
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
	m.sendLocked(target, eventFrame(true, map[string]any{"type": "kicked", "message": "The host removed you from the lobby."}))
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
	m.mu.Unlock()
	if err != nil {
		writeError(w, err)
		return
	}
	m.remove(r)
	writeJSON(w, map[string]bool{"closed": true})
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
	if err == nil {
		// Same phase resolution as the lobby socket, so a host returning before the next reap gets a token.
		_, open, _ := m.resolveLobbyRoom(r.id)
		m.mu.Lock()
		if !open && r.lobby == nil {
			err = &Error{http.StatusConflict, "that game has already started"}
		}
		m.mu.Unlock()
	}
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
