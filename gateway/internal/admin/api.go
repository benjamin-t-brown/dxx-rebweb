package admin

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"

	"github.com/dxx-rebirth/dxx-gateway/internal/bans"
	"github.com/dxx-rebirth/dxx-gateway/internal/missions"
	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
)

const (
	maxBodySize     = 64 << 10
	rpcInvalidParam = -32602
)

// actionSpec describes a proxied mutation: the JSON-RPC method and the exact
// parameter keys it accepts.  Value validation is left to dxx-dedicated, which
// is the authority on ranges; the gateway only refuses unknown or missing keys
// and malformed mission slugs.
type actionSpec struct {
	method   string
	required []string
	optional []string
}

var actions = map[string]actionSpec{
	"kick":           {"kick", []string{"slot_or_name"}, []string{"reason"}},
	"ban":            {"ban", []string{"slot_or_ip", "duration_sec"}, []string{"reason"}},
	"unban":          {"unban", []string{"ip"}, nil},
	"move_team":      {"move_team", []string{"slot_or_name", "team"}, nil},
	"mute":           {"mute", []string{"slot_or_name", "muted"}, nil},
	"say":            {"say", []string{"message"}, nil},
	"switch_map":     {"switch_map", []string{"slug", "level"}, []string{"mode"}},
	"queue_next_map": {"queue_next_map", []string{"slug", "level"}, nil},
	"set_rotation":   {"set_rotation", []string{"list"}, nil},
	"set_rules":      {"set_rules", []string{"patch"}, nil},
	"restart_level":  {"restart_level", nil, nil},
	"end_level":      {"end_level", nil, nil}, // ends the level: intermission, then the map vote / next map
}

func (s actionSpec) build(body []byte) (map[string]json.RawMessage, error) {
	params := map[string]json.RawMessage{}
	if len(bytes.TrimSpace(body)) > 0 {
		if err := json.Unmarshal(body, &params); err != nil || params == nil {
			return nil, errors.New("body must be a JSON object")
		}
	}
	allowed := map[string]bool{}
	for _, k := range s.required {
		allowed[k] = true
		if _, ok := params[k]; !ok {
			return nil, fmt.Errorf("missing parameter %q", k)
		}
	}
	for _, k := range s.optional {
		allowed[k] = true
	}
	for k, v := range params {
		if !allowed[k] {
			return nil, fmt.Errorf("unexpected parameter %q", k)
		}
		if k == "slug" {
			var slug string
			if json.Unmarshal(v, &slug) != nil || !missions.ValidSlug(slug) {
				return nil, errors.New("slug must be a valid mission slug")
			}
		}
	}
	return params, nil
}

// allServers lists configured servers followed by runtime-added ones.
func (a *Admin) allServers() []Server {
	out := append([]Server(nil), a.cfg.Servers...)
	if a.cfg.Source != nil {
		out = append(out, a.cfg.Source()...)
	}
	return out
}

func (a *Admin) lookup(id string) (Server, bool) {
	if s, ok := a.servers[id]; ok {
		return s, true
	}
	if a.cfg.Source != nil {
		for _, s := range a.cfg.Source() {
			if s.ID == id {
				return s, true
			}
		}
	}
	return Server{}, false
}

func (a *Admin) server(w http.ResponseWriter, r *http.Request) (Server, bool) {
	s, ok := a.lookup(r.PathValue("id"))
	if !ok {
		writeErr(w, http.StatusNotFound, "unknown server")
	}
	return s, ok
}

func (a *Admin) passwordRequired(id string) bool {
	return a.cfg.Passwords != nil && a.cfg.Passwords.Required(id)
}

// rpcStatus maps an RPC failure to an HTTP status.
func rpcStatus(err error) int {
	var re *rpcclient.Error
	if errors.As(err, &re) {
		if re.Code == rpcInvalidParam {
			return http.StatusBadRequest
		}
		return http.StatusConflict
	}
	return http.StatusBadGateway
}

func (a *Admin) handleAction(w http.ResponseWriter, r *http.Request, p *principal) {
	srv, ok := a.server(w, r)
	if !ok {
		return
	}
	name := r.PathValue("action")
	spec, ok := actions[name]
	if !ok {
		writeErr(w, http.StatusNotFound, "unknown action")
		return
	}
	body, err := readBody(w, r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "request body too large or unreadable")
		return
	}
	entry := AuditEntry{Time: a.cfg.Now(), Actor: p.actor, Auth: p.kind, IP: p.ip, Server: srv.ID, Action: name}
	if len(bytes.TrimSpace(body)) > 0 && json.Valid(body) {
		entry.Params = compact(body)
	}
	params, err := spec.build(body)
	if err != nil {
		entry.Result, entry.Error = "denied", err.Error()
		a.audit.write(entry)
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	var result json.RawMessage
	if err := srv.Caller.Call(r.Context(), spec.method, params, &result); err != nil {
		entry.Result, entry.Error = "error", err.Error()
		a.audit.write(entry)
		writeErr(w, rpcStatus(err), err.Error())
		return
	}
	entry.Result = "ok"
	a.audit.write(entry)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "result": result})
}

func readBody(w http.ResponseWriter, r *http.Request) ([]byte, error) {
	var buf bytes.Buffer
	_, err := buf.ReadFrom(http.MaxBytesReader(w, r.Body, maxBodySize))
	return buf.Bytes(), err
}

func compact(b []byte) json.RawMessage {
	var out bytes.Buffer
	if json.Compact(&out, b) != nil {
		return nil
	}
	return out.Bytes()
}

// serverView is one row of GET /admin/api/servers.  It never carries a
// password, only whether one is set.
type serverView struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	Game             string `json:"game,omitempty"`
	PasswordRequired bool   `json:"password_required"`
}

func (a *Admin) handleServers(w http.ResponseWriter, r *http.Request, p *principal) {
	all := a.allServers()
	out := make([]serverView, 0, len(all))
	for _, s := range all {
		out = append(out, serverView{ID: s.ID, Name: s.Name, Game: s.Game, PasswordRequired: a.passwordRequired(s.ID)})
	}
	writeJSON(w, http.StatusOK, map[string]any{"servers": out})
}

// handlePassword sets or clears a server's join password:
// POST /admin/api/servers/{id}/password with {"password": "..."}; an empty
// password clears it.  The audit entry records the action only, never the
// password.
func (a *Admin) handlePassword(w http.ResponseWriter, r *http.Request, p *principal) {
	srv, ok := a.server(w, r)
	if !ok {
		return
	}
	if a.cfg.Passwords == nil {
		writeErr(w, http.StatusNotImplemented, "join passwords are not configured")
		return
	}
	body, err := readBody(w, r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "request body too large or unreadable")
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "body must be a JSON object with a password string")
		return
	}
	action := "set"
	if req.Password == "" {
		action = "clear"
	}
	entry := AuditEntry{Time: a.cfg.Now(), Actor: p.actor, Auth: p.kind, IP: p.ip, Server: srv.ID, Action: "password",
		Params: json.RawMessage(`{"action":"` + action + `"}`)}
	if err := a.cfg.Passwords.SetPassword(srv.ID, req.Password); err != nil {
		entry.Result, entry.Error = "denied", err.Error()
		a.audit.write(entry)
		writeErr(w, http.StatusBadRequest, "password must be 1 to 64 characters, or empty to clear")
		return
	}
	entry.Result = "ok"
	a.audit.write(entry)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "password_required": a.passwordRequired(srv.ID)})
}

// maxBanDuration caps an administrator-supplied ban, matching the dedicated
// server's own banlist limit.
const maxBanDuration = 10 * 365 * 24 * time.Hour

func (a *Admin) handleBans(w http.ResponseWriter, r *http.Request, p *principal) {
	if a.cfg.Bans == nil {
		writeErr(w, http.StatusNotImplemented, "gateway bans are not configured")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bans": a.cfg.Bans.List()})
}

// handleAddBan adds a gateway-wide ban.  A duration of zero is permanent; the
// entry may name an exact address, a CIDR prefix, a signed browser session or
// both.  Adding it drops every live session it matches.
func (a *Admin) handleAddBan(w http.ResponseWriter, r *http.Request, p *principal) {
	if a.cfg.Bans == nil {
		writeErr(w, http.StatusNotImplemented, "gateway bans are not configured")
		return
	}
	body, err := readBody(w, r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "request body too large or unreadable")
		return
	}
	var req struct {
		Range       string `json:"range"`
		Session     string `json:"session"`
		Reason      string `json:"reason"`
		DurationSec int    `json:"duration_sec"`
		PublicOnly  bool   `json:"public_only"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "body must be a JSON object")
		return
	}
	if req.DurationSec < 0 || req.DurationSec > int(maxBanDuration/time.Second) {
		writeErr(w, http.StatusBadRequest, "duration_sec must be 0 (permanent) or at most 10 years")
		return
	}
	entry := bans.Entry{Range: req.Range, Session: req.Session, Reason: req.Reason, PublicOnly: req.PublicOnly}
	if req.DurationSec > 0 {
		exp := a.cfg.Now().Add(time.Duration(req.DurationSec) * time.Second)
		entry.Expires = &exp
	}
	params, _ := json.Marshal(map[string]any{
		"range": req.Range, "session": req.Session, "reason": req.Reason,
		"duration_sec": req.DurationSec, "public_only": req.PublicOnly,
	})
	audit := AuditEntry{Time: a.cfg.Now(), Actor: p.actor, Auth: p.kind, IP: p.ip, Action: "ban", Params: params}
	added, err := a.cfg.Bans.Add(entry)
	if err != nil {
		audit.Result, audit.Error = "denied", err.Error()
		a.audit.write(audit)
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	audit.Params, _ = json.Marshal(map[string]any{"id": added.ID, "range": added.Range, "session": added.Session, "reason": added.Reason})
	audit.Result = "ok"
	a.audit.write(audit)
	writeJSON(w, http.StatusCreated, map[string]any{"ban": added})
}

func (a *Admin) handleRemoveBan(w http.ResponseWriter, r *http.Request, p *principal) {
	if a.cfg.Bans == nil {
		writeErr(w, http.StatusNotImplemented, "gateway bans are not configured")
		return
	}
	id := r.PathValue("id")
	audit := AuditEntry{Time: a.cfg.Now(), Actor: p.actor, Auth: p.kind, IP: p.ip, Action: "unban"}
	audit.Params, _ = json.Marshal(map[string]string{"id": id})
	if !a.cfg.Bans.Remove(id) {
		audit.Result, audit.Error = "denied", "unknown ban"
		a.audit.write(audit)
		writeErr(w, http.StatusNotFound, "unknown ban")
		return
	}
	audit.Result = "ok"
	a.audit.write(audit)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *Admin) handleCatalog(w http.ResponseWriter, r *http.Request, p *principal) {
	type entry struct {
		Slug       string `json:"slug"`
		Title      string `json:"title"`
		Game       string `json:"game"`
		Pack       string `json:"pack"`
		LevelCount int    `json:"level_count"`
		SHA256     string `json:"sha256"`
		Size       int64  `json:"size"`
	}
	out := []entry{}
	if a.cfg.Missions != nil {
		for _, m := range a.cfg.Missions() {
			out = append(out, entry{m.Slug, m.Title, m.Game, m.Pack, m.LevelCount, m.SHA256, m.Size})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"missions": out})
}

func (a *Admin) handleAudit(w http.ResponseWriter, r *http.Request, p *principal) {
	writeJSON(w, http.StatusOK, map[string]any{"entries": a.audit.recent()})
}

func (a *Admin) handleServerMaps(w http.ResponseWriter, r *http.Request, p *principal) {
	srv, ok := a.server(w, r)
	if !ok {
		return
	}
	var maps json.RawMessage
	if err := srv.Caller.Call(r.Context(), "maps", nil, &maps); err != nil {
		writeErr(w, rpcStatus(err), err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"maps": maps})
}

// state gathers every read-only view of one server.  Individual failures are
// reported in "errors" so a partially responsive server still renders.
func (a *Admin) state(ctx context.Context, srv Server) map[string]any {
	reads := []struct {
		key, method string
		params      any
	}{
		{"status", "status", nil}, {"players", "players", nil}, {"rules", "rules", nil},
		{"rotation", "rotation", nil}, {"bans", "bans", nil}, {"vote", "vote_status", nil},
		{"events", "recent_events", map[string]int{"limit": 50}},
	}
	var mu sync.Mutex
	var wg sync.WaitGroup
	out := map[string]any{"server": srv.ID, "name": srv.Name, "fetched_at": a.cfg.Now().UTC()}
	errs := map[string]string{}
	for _, rd := range reads {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var v json.RawMessage
			err := srv.Caller.Call(ctx, rd.method, rd.params, &v)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				errs[rd.key] = err.Error()
			} else {
				out[rd.key] = v
			}
		}()
	}
	wg.Wait()
	out["online"] = errs["status"] == ""
	out["errors"] = errs
	return out
}

func (a *Admin) handleState(w http.ResponseWriter, r *http.Request, p *principal) {
	srv, ok := a.server(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, a.state(r.Context(), srv))
}

// handleStream pushes the server state as Server-Sent Events.
func (a *Admin) handleStream(w http.ResponseWriter, r *http.Request, p *principal) {
	srv, ok := a.server(w, r)
	if !ok {
		return
	}
	fl, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	tick := time.NewTicker(a.cfg.StreamInterval)
	defer tick.Stop()
	for {
		b, err := json.Marshal(a.state(r.Context(), srv))
		if err != nil {
			return
		}
		if _, err := fmt.Fprintf(w, "event: state\ndata: %s\n\n", b); err != nil {
			return
		}
		fl.Flush()
		select {
		case <-r.Context().Done():
			return
		case <-tick.C:
			if p.kind == "session" {
				c, err := r.Cookie(cookieName)
				if err != nil || !a.sessions.valid(c.Value, a.cfg.Now()) {
					return
				}
			}
		}
	}
}
