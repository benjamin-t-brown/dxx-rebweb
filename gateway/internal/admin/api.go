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

func (a *Admin) server(w http.ResponseWriter, r *http.Request) (Server, bool) {
	s, ok := a.servers[r.PathValue("id")]
	if !ok {
		writeErr(w, http.StatusNotFound, "unknown server")
	}
	return s, ok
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

func (a *Admin) handleServers(w http.ResponseWriter, r *http.Request, p *principal) {
	out := make([]Server, 0, len(a.cfg.Servers))
	out = append(out, a.cfg.Servers...)
	writeJSON(w, http.StatusOK, map[string]any{"servers": out})
}

func (a *Admin) handleCatalog(w http.ResponseWriter, r *http.Request, p *principal) {
	type entry struct {
		Slug   string `json:"slug"`
		Title  string `json:"title"`
		Game   string `json:"game"`
		SHA256 string `json:"sha256"`
		Size   int64  `json:"size"`
	}
	out := []entry{}
	if a.cfg.Missions != nil {
		for _, m := range a.cfg.Missions() {
			out = append(out, entry{m.Slug, m.Title, m.Game, m.SHA256, m.Size})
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
