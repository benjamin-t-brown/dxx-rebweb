package registry

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"time"
)

type streamSubscriber struct {
	id      string
	changed chan struct{}
}

// The registry mutex protects stream admission and the subscriber set.
type streamSubscriptions struct {
	active     map[*streamSubscriber]struct{}
	byIP       map[string]int
	done       chan struct{}
	max, perIP int
	coalesce   time.Duration
	heartbeat  time.Duration
}

func newStreamSubscriptions() streamSubscriptions {
	return streamSubscriptions{
		active: make(map[*streamSubscriber]struct{}), byIP: make(map[string]int),
		done: make(chan struct{}), max: 512, perIP: 8,
		coalesce: time.Second, heartbeat: 25 * time.Second,
	}
}

func (r *Registry) subscribe(id, ip string) (*streamSubscriber, int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.streams.active) >= r.streams.max {
		return nil, http.StatusServiceUnavailable
	}
	select {
	case <-r.streams.done:
		return nil, http.StatusServiceUnavailable
	default:
	}
	if r.streams.byIP[ip] >= r.streams.perIP {
		return nil, http.StatusTooManyRequests
	}
	sub := &streamSubscriber{id: id, changed: make(chan struct{}, 1)}
	r.streams.active[sub] = struct{}{}
	r.streams.byIP[ip]++
	return sub, 0
}

func (r *Registry) unsubscribe(sub *streamSubscriber, ip string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.streams.active, sub)
	r.streams.byIP[ip]--
	if r.streams.byIP[ip] == 0 {
		delete(r.streams.byIP, ip)
	}
}

func (r *Registry) notifyStreamsLocked(id string) {
	for sub := range r.streams.active {
		if sub.id == "" || sub.id == id {
			select {
			case sub.changed <- struct{}{}:
			default: // The subscriber will read the latest snapshot.
			}
		}
	}
}

// CloseStreams ends in-flight streams and refuses new ones during shutdown.
func (r *Registry) CloseStreams() {
	r.mu.Lock()
	defer r.mu.Unlock()
	select {
	case <-r.streams.done:
	default:
		close(r.streams.done)
	}
}

type serversSnapshot struct {
	Now     int64    `json:"now"`
	Servers []Server `json:"servers"`
}

func (r *Registry) serverSnapshot() serversSnapshot {
	servers := r.Servers()
	return serversSnapshot{Now: r.opts.Now().UnixMilli(), Servers: servers}
}

func sameListing(a, b Server) bool {
	// Poll timestamps and elapsed uptime advance even when the listing is
	// unchanged, and the gateway->server ping jitters on every poll, so none
	// of them may trigger a push on their own. Still include all three fields
	// in the payload sent to clients.
	a.UpdatedAt, b.UpdatedAt = time.Time{}, time.Time{}
	a.UptimeSec, b.UptimeSec = 0, 0
	a.PingMS, b.PingMS = 0, 0
	return reflect.DeepEqual(a, b)
}

func sameListings(a, b []Server) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if !sameListing(a[i], b[i]) {
			return false
		}
	}
	return true
}

func (r *Registry) handleStream(w http.ResponseWriter, req *http.Request) {
	id, ip := req.URL.Query().Get("id"), r.clientIP(req)
	sub, status := r.subscribe(id, ip)
	if sub == nil {
		w.Header().Set("Retry-After", "15")
		writeJSONError(w, status, "server stream capacity reached")
		return
	}
	defer r.unsubscribe(sub, ip)

	var previousList []Server
	var previousServer Server
	var present bool
	next := func(initial bool) (string, any) {
		if id == "" {
			snapshot := r.serverSnapshot()
			if !initial && sameListings(previousList, snapshot.Servers) {
				return "", nil
			}
			previousList = snapshot.Servers
			return "servers", snapshot
		}
		server, found := r.Get(id)
		switch {
		case found && (!present || !sameListing(previousServer, server)):
			previousServer, present = server, true
			return "server", server
		case !found && present:
			present = false
			return "removed", id
		default:
			return "", nil
		}
	}

	event, payload := next(true)
	if event == "" {
		writeJSONError(w, http.StatusNotFound, "unknown server")
		return
	}
	controller := http.NewResponseController(w)
	write := func(frame string) bool {
		// A stalled client holds no registry locks and has a bounded write.
		if err := controller.SetWriteDeadline(time.Now().Add(3 * time.Second)); err != nil {
			return false
		}
		if _, err := fmt.Fprint(w, frame); err != nil {
			return false
		}
		if err := controller.Flush(); err != nil {
			return false
		}
		return controller.SetWriteDeadline(time.Time{}) == nil
	}
	send := func(prefix, event string, payload any) bool {
		data, err := json.Marshal(payload)
		return err == nil && write(fmt.Sprintf("%sevent: %s\ndata: %s\n\n", prefix, event, data))
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	if !send("retry: 5000\n", event, payload) {
		return
	}

	heartbeat := time.NewTicker(r.streams.heartbeat)
	defer heartbeat.Stop()
	update := time.NewTimer(r.streams.coalesce)
	update.Stop()
	defer update.Stop()
	changed := sub.changed
	var pending <-chan time.Time
	for {
		select {
		case <-req.Context().Done():
			return
		case <-r.streams.done:
			return
		case <-changed:
			update.Reset(r.streams.coalesce)
			pending, changed = update.C, nil
		case <-pending:
			// Include any changes that arrived during the window in this read.
			select {
			case <-sub.changed:
			default:
			}
			pending, changed = nil, sub.changed
			if event, payload := next(false); event != "" && !send("", event, payload) {
				return
			}
		case <-heartbeat.C:
			if !write(": heartbeat\n\n") {
				return
			}
		}
	}
}
