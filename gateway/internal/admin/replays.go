package admin

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"

	"github.com/dxx-rebirth/dxx-gateway/internal/replays"
)

// handleReplays lists the retained match recordings.
func (a *Admin) handleReplays(w http.ResponseWriter, r *http.Request, p *principal) {
	if a.cfg.Replays == nil {
		writeJSON(w, http.StatusOK, map[string]any{"replays": []*replays.Entry{}, "enabled": false})
		return
	}
	entries, total := a.cfg.Replays.List(replays.ListOptions{Limit: 100})
	writeJSON(w, http.StatusOK, map[string]any{
		"replays": entries, "total": total, "enabled": true, "dir": a.cfg.Replays.Dir(),
	})
}

// handleDeleteReplay removes one recording and its metadata.
func (a *Admin) handleDeleteReplay(w http.ResponseWriter, r *http.Request, p *principal) {
	if a.cfg.Replays == nil {
		writeErr(w, http.StatusNotImplemented, "replays are not configured")
		return
	}
	id := r.PathValue("id")
	entry := AuditEntry{Time: a.cfg.Now(), Actor: p.actor, Auth: p.kind, IP: p.ip,
		Action: "replay_delete", Params: json.RawMessage(`{"id":` + quoteJSON(id) + `}`)}
	if err := a.cfg.Replays.Delete(id); err != nil {
		entry.Result, entry.Error = "denied", err.Error()
		a.audit.write(entry)
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, http.StatusNotFound, "no such replay")
		} else {
			writeErr(w, http.StatusBadRequest, "invalid replay id")
		}
		return
	}
	entry.Result = "ok"
	a.audit.write(entry)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handlePruneReplays applies the count/byte retention policy now.  The
// recorder applies its own limits after every match; this lets an operator
// reclaim space immediately after changing policy.
func (a *Admin) handlePruneReplays(w http.ResponseWriter, r *http.Request, p *principal) {
	if a.cfg.Replays == nil {
		writeErr(w, http.StatusNotImplemented, "replays are not configured")
		return
	}
	body, err := readBody(w, r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "request body too large or unreadable")
		return
	}
	var req struct {
		MaxReplays  int   `json:"max_replays"`
		MaxReplayMB int64 `json:"max_replay_mb"`
	}
	if len(body) > 0 {
		if err := json.Unmarshal(body, &req); err != nil {
			writeErr(w, http.StatusBadRequest, "body must be a JSON object")
			return
		}
	}
	if req.MaxReplays < 0 || req.MaxReplays > 100000 || req.MaxReplayMB < 0 || req.MaxReplayMB > 1<<20 {
		writeErr(w, http.StatusBadRequest, "retention limits are out of range")
		return
	}
	deleted, err := a.cfg.Replays.Prune(req.MaxReplays, req.MaxReplayMB)
	entry := AuditEntry{Time: a.cfg.Now(), Actor: p.actor, Auth: p.kind, IP: p.ip,
		Action: "replay_prune", Params: json.RawMessage(`{"max_replays":` + itoa(req.MaxReplays) + `,"max_replay_mb":` + itoa64(req.MaxReplayMB) + `}`)}
	if err != nil {
		entry.Result, entry.Error = "denied", err.Error()
		a.audit.write(entry)
		writeErr(w, http.StatusInternalServerError, "could not prune replays")
		return
	}
	entry.Result = "ok"
	a.audit.write(entry)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": deleted})
}

func quoteJSON(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func itoa64(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}
