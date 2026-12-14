package rooms

import (
	"context"
	"log"
	"maps"
	"net/http"
	"strings"
	"time"

	"github.com/dxx-rebirth/dxx-gateway/internal/registry"
	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
)

const (
	blueTeam = "blue"
	redTeam  = "red"
)

// lobbyTeams remembers a pilot's choice even when their lobby socket closes.
// The zero value enables auto-balance. Manager.mu guards the lobby's copy.
type lobbyTeams struct {
	byCallsign     map[string]string
	autoBalanceOff bool
}

func (t lobbyTeams) clone() lobbyTeams {
	t.byCallsign = maps.Clone(t.byCallsign)
	return t
}

func (t *lobbyTeams) set(mem *member, team string) {
	mem.team = team
	if team == "" {
		return
	}
	if t.byCallsign == nil {
		t.byCallsign = make(map[string]string)
	}
	t.byCallsign[strings.ToLower(mem.name)] = team
}

func otherTeam(team string) string {
	if team == blueTeam {
		return redTeam
	}
	return blueTeam
}

// teamDifference is the Blue count minus the Red count.
func teamDifference(team string) int {
	switch team {
	case blueTeam:
		return 1
	case redTeam:
		return -1
	default:
		return 0
	}
}

func smallerTeam(difference int) string {
	if difference > 0 {
		return redTeam
	}
	return blueTeam
}

func (lb *lobby) teamDifference() int {
	difference := 0
	for _, mem := range lb.members {
		difference += teamDifference(mem.team)
	}
	return difference
}

func (lb *lobby) assignTeam(mem *member, difference int) {
	team := lb.teams.byCallsign[strings.ToLower(mem.name)]
	if team == "" {
		team = smallerTeam(difference)
	}
	lb.teams.set(mem, team)
}

func (lb *lobby) updateTeamMode(mode string) {
	enabled := registry.IsTeamMode(mode)
	if enabled == registry.IsTeamMode(lb.v.mode) {
		return
	}
	lb.teams = lobbyTeams{}
	difference := 0
	for _, mem := range lb.members {
		mem.team = ""
		if enabled {
			lb.assignTeam(mem, difference)
			difference += teamDifference(mem.team)
		}
	}
}

func (lb *lobby) checkTeamEdit() error {
	switch {
	case lb.live:
		return errMatchLive
	case lb.starting:
		return &Error{http.StatusConflict, "the game is starting"}
	case lb.cd != nil:
		return errCountdown
	case !registry.IsTeamMode(lb.v.mode):
		return &Error{http.StatusConflict, "this lobby is not playing a team game"}
	}
	return nil
}

func (m *Manager) switchLobbyTeam(id string, mem *member) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := m.seatedLocked(id, mem)
	if r == nil {
		return
	}
	if err := r.lobby.checkTeamEdit(); err != nil {
		m.sendLocked(mem, errorFrame(err.Error()))
		return
	}
	m.moveLobbyTeamLocked(r, mem, otherTeam(mem.team))
}

func (m *Manager) moveLobbyTeamLocked(r *room, mem *member, team string) {
	if mem.team == team {
		return
	}
	r.lobby.teams.set(mem, team)
	label := "Blue"
	if team == redTeam {
		label = "Red"
	}
	m.announceTeamsLocked(r, mem.name+" joined "+label+".")
}

func (m *Manager) announceTeamsLocked(r *room, line string) {
	m.publishCueLocked(r, "", line, "", presenceCue)
	m.broadcastStateLocked(r)
	m.syncLobbyLocked(r)
}

// Host actions use callsign and team for move-team, and autoBalance for
// auto-balance. balance-teams needs no body.
func (m *Manager) handleLobbyTeams(action string) http.HandlerFunc {
	return func(w http.ResponseWriter, req *http.Request) {
		var body struct {
			Callsign    string `json:"callsign"`
			Team        string `json:"team"`
			AutoBalance *bool  `json:"autoBalance"`
		}
		if action != "balance" {
			if err := decodeBody(w, req, &body); err != nil {
				writeError(w, err)
				return
			}
		}
		m.mu.Lock()
		r, err := m.hostLobbyLocked(req)
		if err == nil {
			err = r.lobby.checkTeamEdit()
		}
		if err == nil {
			switch action {
			case "move":
				err = m.hostMoveLobbyTeamLocked(r, body.Callsign, body.Team)
			case "balance":
				m.balanceLobbyTeamsLocked(r)
			case "auto-balance":
				if body.AutoBalance == nil {
					err = invalid("autoBalance must be true or false")
				} else if enabled := !r.lobby.teams.autoBalanceOff; enabled != *body.AutoBalance {
					r.lobby.teams.autoBalanceOff = !*body.AutoBalance
					line := "Auto-balance enabled."
					if !*body.AutoBalance {
						line = "Auto-balance disabled."
					}
					m.announceTeamsLocked(r, line)
				}
			}
		}
		m.mu.Unlock()
		if err != nil {
			writeError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
}

func (m *Manager) hostMoveLobbyTeamLocked(r *room, name, team string) error {
	if team != blueTeam && team != redTeam {
		return invalid("team must be blue or red")
	}
	for _, mem := range r.lobby.members {
		if strings.EqualFold(mem.name, name) {
			m.moveLobbyTeamLocked(r, mem, team)
			return nil
		}
	}
	return &Error{http.StatusNotFound, "no player by that callsign is in this lobby"}
}

func (m *Manager) balanceLobbyTeamsLocked(r *room) {
	lb := r.lobby
	difference := lb.teamDifference()
	if difference >= -1 && difference <= 1 {
		return
	}
	target := smallerTeam(difference)
	for i := len(lb.members) - 1; i >= 0 && (difference < -1 || difference > 1); i-- {
		mem := lb.members[i]
		if mem.team == otherTeam(target) {
			lb.teams.set(mem, target)
			difference += 2 * teamDifference(target)
		}
	}
	m.announceTeamsLocked(r, "Teams balanced.")
}

const (
	teamPollInterval = 250 * time.Millisecond
	teamRPCTimeout   = 400 * time.Millisecond
	teamMoveAttempts = 3
)

type teamPlayer struct {
	Slot  int    `json:"slot"`
	Name  string `json:"name"`
	State string `json:"state"`
	Team  string `json:"team"`
}

type teamSeat struct {
	slot int
	name string
}

// rosterTeamNames includes the browser shell's pilotName spelling as a
// fallback. Exact callsigns still work for native clients.
func (t lobbyTeams) rosterTeamNames() map[string]string {
	names := make(map[string]string, len(t.byCallsign))
	for name, team := range t.byCallsign {
		alias := strings.Map(func(c rune) rune {
			if c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '_' {
				return c
			}
			return '_'
		}, name)
		if prior, ok := names[alias]; ok && prior != team {
			names[alias] = "" // conflicting aliases cannot identify a pilot
		} else {
			names[alias] = team
		}
	}
	maps.Copy(names, t.byCallsign)
	return names
}

// startTeamPlacementLocked runs independently of the launch and status paths.
// The process context ends the poll even if another round reuses the room ID.
func (r *room) startTeamPlacementLocked(mode string) {
	if r.engineChat != nil && registry.IsTeamMode(mode) {
		go r.matchTeams.placeMatchTeams(r.engineChat.ctx, r.engineChat.rpc, r.id)
	}
}

func (t lobbyTeams) placeMatchTeams(ctx context.Context, rpc *rpcclient.Client, roomID string) {
	roster := t.rosterTeamNames()
	ticker := time.NewTicker(teamPollInterval)
	defer ticker.Stop()
	var attempts map[teamSeat]int
	for ctx.Err() == nil {
		attempts = pollMatchTeams(ctx, rpc, roomID, roster, !t.autoBalanceOff, attempts)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func pollMatchTeams(ctx context.Context, rpc *rpcclient.Client, roomID string, roster map[string]string, autoBalance bool, previous map[teamSeat]int) map[teamSeat]int {
	callCtx, cancel := context.WithTimeout(ctx, teamRPCTimeout)
	var players []teamPlayer
	err := rpc.Call(callCtx, "players", nil, &players)
	cancel()
	if err != nil {
		return previous // a failed sample says nothing about who disconnected
	}
	active := players[:0]
	nameCounts := make(map[string]int, len(players))
	difference := 0
	for _, p := range players {
		if p.Slot < 1 || p.Name == "" || p.State == "empty" || p.State == "disconnected" || teamDifference(p.Team) == 0 {
			continue
		}
		p.Name = strings.ToLower(p.Name)
		active = append(active, p)
		nameCounts[p.Name]++
		difference += teamDifference(p.Team)
	}
	current := make(map[teamSeat]int, len(active))
	// Apply roster choices first, so a simultaneous late arrival balances
	// against those choices and the moves already made in this sample.
	for _, rostered := range []bool{true, false} {
		for _, p := range active {
			team := roster[p.Name]
			if (team != "") != rostered {
				continue
			}
			seat := teamSeat{p.Slot, p.Name}
			attempts := previous[seat]
			if attempts < teamMoveAttempts && (rostered || autoBalance) && ctx.Err() == nil {
				if !rostered {
					team = smallerTeam(difference - teamDifference(p.Team))
				}
				attempts++
				callCtx, cancel := context.WithTimeout(ctx, teamRPCTimeout)
				// Duplicate names and short all-digit names are ambiguous in
				// the engine's callsign resolver. Use the polled slot for them.
				var target any = p.Name
				if nameCounts[p.Name] > 1 || len(p.Name) <= 3 && strings.Trim(p.Name, "0123456789") == "" {
					target = p.Slot
				}
				err := rpc.Call(callCtx, "move_team", map[string]any{"slot_or_name": target, "team": team}, nil)
				cancel()
				if err == nil {
					attempts = teamMoveAttempts
					difference += teamDifference(team) - teamDifference(p.Team)
				} else if ctx.Err() == nil {
					log.Printf("rooms: %s: move_team for %q to %s (attempt %d/%d): %v", roomID, p.Name, team, attempts, teamMoveAttempts, err)
				}
			}
			current[seat] = attempts
		}
	}
	return current
}
