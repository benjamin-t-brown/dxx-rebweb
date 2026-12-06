package admin

import (
	"encoding/json"
	"io"
	"sync"
	"time"
)

// AuditEntry is one line of the structured audit log.
type AuditEntry struct {
	Time   time.Time       `json:"time"`
	Actor  string          `json:"actor"`
	Auth   string          `json:"auth,omitempty"` // "session", "token" or "none"
	IP     string          `json:"ip"`
	Server string          `json:"server,omitempty"`
	Action string          `json:"action"`
	Params json.RawMessage `json:"params,omitempty"`
	Result string          `json:"result"` // "ok", "error", "denied"
	Error  string          `json:"error,omitempty"`
}

const auditRing = 200

// auditLog writes JSON lines and keeps the most recent entries in memory.
type auditLog struct {
	mu   sync.Mutex
	w    io.Writer
	ring []AuditEntry
}

func (a *auditLog) write(e AuditEntry) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.ring) >= auditRing {
		copy(a.ring, a.ring[1:])
		a.ring = a.ring[:auditRing-1]
	}
	a.ring = append(a.ring, e)
	if a.w != nil {
		if line, err := json.Marshal(e); err == nil {
			_, _ = a.w.Write(append(line, '\n'))
		}
	}
}

// recent returns entries newest first.
func (a *auditLog) recent() []AuditEntry {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := make([]AuditEntry, len(a.ring))
	for i, e := range a.ring {
		out[len(a.ring)-1-i] = e
	}
	return out
}
