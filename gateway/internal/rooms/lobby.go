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
	AllowJoinInProgress bool          `json:"allow_join_in_progress"`
	InviteURL           string        `json:"invite_url,omitempty"`
	Host                string        `json:"host"`
	Players             []lobbyPlayer `json:"players"`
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
	if err := m.deps.Registry.SetLobby(s); err != nil {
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
		Unlisted: r.unlisted, RequireLogin: r.requireLogin, AllowJoinInProgress: lb.v.allowJoinInProgress}
	if r.unlisted {
		st.InviteURL = m.inviteURL(r.id)
	}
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
	r := m.rooms[req.PathValue("id")]
	if r == nil {
		return nil, &Error{http.StatusNotFound, "no such room"}
	}
	if r.lobby == nil {
		return nil, &Error{http.StatusConflict, "that game has already started"}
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
	if r == nil || r.lobby == nil {
		return &Error{http.StatusNotFound, "no such lobby"}
	}
	lb := r.lobby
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
	if len(lb.members) == 0 {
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
	expired := r.lobby != nil && !r.lobby.starting && len(r.lobby.members) == 0 && now.Sub(r.started) > m.grace
	m.mu.Unlock()
	if expired {
		log.Printf("rooms: reaping unjoined lobby %s", r.id)
		m.remove(r)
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
				m.sendLocked(mem, errorFrame(err.Error()))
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

// chat relays a sanitized, rate-limited chat line to everyone in the lobby.
func (m *Manager) chat(id string, mem *member, text string) {
	clean := cleanChat(text)
	m.mu.Lock()
	defer m.mu.Unlock()
	r := m.seatedLocked(id, mem)
	if r == nil {
		return
	}
	if clean == "" {
		m.sendLocked(mem, errorFrame("chat message is empty"))
		return
	}
	if !mem.chat.Allow("chat") {
		m.sendLocked(mem, errorFrame("you are sending chat too fast"))
		return
	}
	f := eventFrame(false, map[string]any{"type": "chat", "from": mem.name, "text": clean})
	for _, o := range r.lobby.members {
		m.sendLocked(o, f)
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
	addr, _ := netip.ParseAddr(m.deps.ClientIP(req))
	m.mu.Lock()
	r := m.rooms[id]
	open := r != nil && r.lobby != nil && !r.lobby.starting
	public := r == nil || !r.unlisted
	m.mu.Unlock()
	if !open {
		http.Error(w, "no such lobby, or the game has started", http.StatusNotFound)
		return
	}
	if m.banned(Requester{IP: m.deps.ClientIP(req), Session: sid, Account: account}, public) {
		http.Error(w, "this address or session is banned from the gateway", http.StatusForbidden)
		return
	}
	if m.deps.Login != nil && m.deps.Login.Required(id) && !m.deps.Login.Allowed(req) {
		http.Error(w, "this lobby requires a verified login: "+m.deps.Login.LoginURL("/?room="+id), http.StatusForbidden)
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

// handleLobbyStart: the host starts the game.  The server is spawned with the
// lobby's settings, and each member is sent the new game's address and its own
// single-use join token.
func (m *Manager) handleLobbyStart(w http.ResponseWriter, req *http.Request) {
	r, err := m.beginStart(req)
	if err != nil {
		writeError(w, err)
		return
	}
	m.mu.Lock()
	v := r.lobby.v
	/* Everyone waiting in the lobby is part of the round's roster, even if
	 * their first game connection completes after the first player spawned. */
	for _, mem := range r.lobby.members {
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
	lb := r.lobby
	r.lobby = nil
	// The startup grace runs from the moment the server is up: the members have
	// yet to load the game and join it, and a lobby that stood long must not
	// have its new server reaped as empty.
	r.started = m.deps.Now()
	wsURL := m.wsURL(r.id)
	for _, mem := range lb.members {
		// Every waiting player is now part of the match, even when
		// join-in-progress is off: their browser identity may reclaim the
		// slot after a disconnect.
		m.rememberRosterLocked(r, Requester{IP: mem.addr.String(), Session: mem.sid, Account: mem.account})
		token := ""
		if lb.protected {
			tok, err := m.deps.Auth.Issue(r.id)
			if err != nil {
				log.Printf("rooms: %s: join token for %s: %v", r.id, mem.name, err)
				m.sendLocked(mem, eventFrame(true, map[string]any{"type": "closed", "message": "The game started, but your join token could not be issued."}))
				continue
			}
			token = tok
		}
		m.sendLocked(mem, eventFrame(true, map[string]any{"type": "starting", "ws_url": wsURL, "token": token}))
	}
	lb.members = nil
	m.mu.Unlock()
	writeJSON(w, map[string]string{"id": r.id, "ws_url": wsURL})
}

// beginStart checks that the host may start the lobby, and marks it starting.
func (m *Manager) beginStart(req *http.Request) (*room, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, err := m.hostLobbyLocked(req)
	if err != nil {
		return nil, err
	}
	switch {
	case r.lobby.starting:
		return nil, &Error{http.StatusConflict, "the game is already starting"}
	case len(r.lobby.members) == 0:
		return nil, &Error{http.StatusConflict, "nobody is in the lobby yet"}
	}
	r.lobby.starting = true
	return r, nil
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
	if err == nil && r.lobby.starting {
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
