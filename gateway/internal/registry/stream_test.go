package registry

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func streamServer(t *testing.T, r *Registry) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	r.Register(mux)
	s := httptest.NewServer(mux)
	s.Client().Transport.(*http.Transport).ResponseHeaderTimeout = 3 * time.Second
	t.Cleanup(s.Close)
	return s
}

func streamRequest(t *testing.T, s *httptest.Server, path, ip string) (*http.Response, context.CancelFunc) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Test-Client-IP", ip)
	res, err := s.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { res.Body.Close() })
	return res, cancel
}

func streamFrames(t *testing.T, res *http.Response) <-chan string {
	t.Helper()
	if res.StatusCode != http.StatusOK || res.Header.Get("Content-Type") != "text/event-stream" ||
		res.Header.Get("Cache-Control") != "no-cache" || res.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatalf("stream status %d, headers %v", res.StatusCode, res.Header)
	}
	frames := make(chan string)
	done := make(chan struct{})
	t.Cleanup(func() { close(done) })
	go func() {
		defer close(frames)
		scanner := bufio.NewScanner(res.Body)
		scanner.Buffer(make([]byte, 4096), 4<<20)
		var frame strings.Builder
		for scanner.Scan() {
			if scanner.Text() != "" {
				frame.WriteString(scanner.Text())
				frame.WriteByte('\n')
				continue
			}
			select {
			case frames <- frame.String():
			case <-done:
				return
			}
			frame.Reset()
		}
	}()
	return frames
}

func nextFrame(t *testing.T, frames <-chan string) string {
	t.Helper()
	select {
	case frame, ok := <-frames:
		if !ok {
			t.Fatal("stream closed before the next event")
		}
		return frame
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stream event")
		return ""
	}
}

func streamData(t *testing.T, frame, event string) string {
	t.Helper()
	for _, line := range strings.Split(frame, "\n") {
		if data, ok := strings.CutPrefix(line, "data: "); ok && strings.Contains(frame, "event: "+event+"\n") {
			return data
		}
	}
	t.Fatalf("expected %s event, got %q", event, frame)
	return ""
}

func quietStream(t *testing.T, frames <-chan string, duration time.Duration) {
	t.Helper()
	select {
	case frame := <-frames:
		t.Fatalf("unexpected event or disconnect: %q", frame)
	case <-time.After(duration):
	}
}

func readListing(t *testing.T, s *httptest.Server, path string) string {
	t.Helper()
	res, _ := streamRequest(t, s, path, "")
	var raw json.RawMessage
	if err := json.NewDecoder(res.Body).Decode(&raw); err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != http.StatusOK {
		t.Fatalf("listing status %d: %s", res.StatusCode, raw)
	}
	return string(raw)
}

func TestStreamSnapshotsAndChanges(t *testing.T) {
	now := time.Unix(100, 0)
	r := New(Options{Servers: []ServerConfig{{ID: "arena"}}, Now: func() time.Time { return now }})
	r.streams.coalesce = 200 * time.Millisecond
	entry := r.servers["arena"]
	initial := Server{ID: "arena", Name: "Arena", Online: true, UpdatedAt: now, UptimeSec: 20}
	r.storePoll(entry, &initial)
	s := streamServer(t, r)
	res, _ := streamRequest(t, s, "/api/servers/stream", "")
	frames := streamFrames(t, res)
	first := nextFrame(t, frames)
	if !strings.Contains(first, "retry: 5000\n") {
		t.Fatalf("missing retry hint: %q", first)
	}
	if got, want := streamData(t, first, "servers"), readListing(t, s, "/api/servers"); got != want {
		t.Fatalf("snapshot %s differs from listing %s", got, want)
	}

	identical := initial
	identical.UpdatedAt = now.Add(5 * time.Second)
	identical.UptimeSec += 5
	r.storePoll(entry, &identical)
	quietStream(t, frames, 2*r.streams.coalesce)

	firstChange := initial
	firstChange.Players = 1
	r.storePoll(entry, &firstChange)
	quietStream(t, frames, 50*time.Millisecond)
	for i := 2; i <= 8; i++ {
		poll := initial
		poll.Players = i
		r.storePoll(entry, &poll)
	}
	if got, want := streamData(t, nextFrame(t, frames), "servers"), readListing(t, s, "/api/servers"); got != want {
		t.Fatalf("coalesced update %s differs from listing %s", got, want)
	}
	quietStream(t, frames, 2*r.streams.coalesce)
	r.RemoveServer("arena")
	if got := streamData(t, nextFrame(t, frames), "servers"); !strings.Contains(got, `"servers":[]`) {
		t.Fatalf("removed server still listed: %s", got)
	}
}

func TestStreamIgnoresPingJitter(t *testing.T) {
	now := time.Unix(100, 0)
	r := New(Options{Servers: []ServerConfig{{ID: "arena"}}, Now: func() time.Time { return now }})
	r.streams.coalesce = 100 * time.Millisecond
	entry := r.servers["arena"]
	initial := Server{ID: "arena", Name: "Arena", Online: true, UpdatedAt: now, PingMS: 35}
	r.storePoll(entry, &initial)
	s := streamServer(t, r)
	res, _ := streamRequest(t, s, "/api/servers/stream", "")
	frames := streamFrames(t, res)
	streamData(t, nextFrame(t, frames), "servers")

	for _, ping := range []int{1, 17, 3} {
		jitter := initial
		jitter.PingMS = ping
		r.storePoll(entry, &jitter)
	}
	quietStream(t, frames, 3*r.streams.coalesce)

	change := initial
	change.PingMS = 9
	change.Players = 2
	r.storePoll(entry, &change)
	got := streamData(t, nextFrame(t, frames), "servers")
	if !strings.Contains(got, `"players":2`) || !strings.Contains(got, `"ping_ms":9`) {
		t.Fatalf("real change frame lacks latest players/ping_ms: %s", got)
	}
}

func TestStreamRoomVisibility(t *testing.T) {
	r := New(Options{Servers: []ServerConfig{{ID: "arena"}}})
	r.streams.coalesce = 20 * time.Millisecond
	r.storePoll(r.servers["arena"], &Server{ID: "arena", Online: true})
	listed := Server{ID: "listed", Name: "Listed"}
	secret := Server{ID: "invite-only", Name: "Secret", Unlisted: true}
	if err := r.SetLobby(listed); err != nil {
		t.Fatal(err)
	}
	if err := r.SetLobby(secret); err != nil {
		t.Fatal(err)
	}
	s := streamServer(t, r)
	open := func(path string) <-chan string {
		res, _ := streamRequest(t, s, path, "")
		return streamFrames(t, res)
	}
	all := open("/api/servers/stream")
	if frame := nextFrame(t, all); !strings.Contains(frame, "listed") || strings.Contains(frame, secret.ID) {
		t.Fatalf("unexpected public snapshot: %q", frame)
	}
	var private <-chan string
	for _, id := range []string{"arena", secret.ID} {
		watch := open("/api/servers/stream?id=" + id)
		if got, want := streamData(t, nextFrame(t, watch), "server"), readListing(t, s, "/api/servers/"+id); got != want {
			t.Fatalf("room snapshot %s differs from lookup %s", got, want)
		}
		if id == secret.ID {
			private = watch
		}
	}
	if err := r.SetPostGame(secret); err != nil {
		t.Fatal(err)
	}
	if got := streamData(t, nextFrame(t, private), "server"); !strings.Contains(got, `"state":"postgame"`) {
		t.Fatalf("private room missed postgame: %s", got)
	}
	quietStream(t, all, 2*r.streams.coalesce)
	listed.Unlisted = true
	if err := r.SetLobby(listed); err != nil {
		t.Fatal(err)
	}
	if got := streamData(t, nextFrame(t, all), "servers"); strings.Contains(got, listed.ID) || !strings.Contains(got, "arena") {
		t.Fatalf("unexpected list after unlisting a room: %s", got)
	}
	r.UnlistLobby(secret.ID)
	if got := streamData(t, nextFrame(t, private), "removed"); got != `"invite-only"` {
		t.Fatalf("bad removal event: %s", got)
	}
	res, _ := streamRequest(t, s, "/api/servers/stream?id=missing", "")
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("missing room status %d", res.StatusCode)
	}
}

func TestStreamHeartbeat(t *testing.T) {
	r := New(Options{})
	r.streams.heartbeat = 20 * time.Millisecond
	s := streamServer(t, r)
	res, _ := streamRequest(t, s, "/api/servers/stream", "")
	frames := streamFrames(t, res)
	streamData(t, nextFrame(t, frames), "servers")
	if got := nextFrame(t, frames); got != ": heartbeat\n" {
		t.Fatalf("bad heartbeat: %q", got)
	}
}

func TestStreamCapsDisconnectAndShutdown(t *testing.T) {
	r := New(Options{ClientIP: func(req *http.Request) string { return req.Header.Get("Test-Client-IP") }})
	r.streams.max, r.streams.perIP = 2, 1
	s := streamServer(t, r)
	const path = "/api/servers/stream"
	first, disconnect := streamRequest(t, s, path, "192.0.2.1")
	duplicate, _ := streamRequest(t, s, path, "192.0.2.1")
	second, _ := streamRequest(t, s, path, "192.0.2.2")
	excess, _ := streamRequest(t, s, path, "192.0.2.3")
	if first.StatusCode != 200 || duplicate.StatusCode != 429 || second.StatusCode != 200 || excess.StatusCode != 503 {
		t.Fatalf("unexpected statuses: %d %d %d %d", first.StatusCode, duplicate.StatusCode, second.StatusCode, excess.StatusCode)
	}
	disconnect()
	waitForStreams := func(want int) {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for {
			r.mu.RLock()
			active, ips := len(r.streams.active), len(r.streams.byIP)
			r.mu.RUnlock()
			if active == want && ips == want {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("wanted %d streams and IPs, have %d and %d", want, active, ips)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	waitForStreams(1)
	reconnected, _ := streamRequest(t, s, path, "192.0.2.1")
	if reconnected.StatusCode != 200 {
		t.Fatalf("reconnection status %d", reconnected.StatusCode)
	}
	r.CloseStreams()
	waitForStreams(0)
	closed, _ := streamRequest(t, s, path, "192.0.2.1")
	if closed.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("shutdown status %d", closed.StatusCode)
	}
}
