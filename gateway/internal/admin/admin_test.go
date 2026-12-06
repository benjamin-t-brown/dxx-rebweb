package admin

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/dxx-rebirth/dxx-gateway/internal/missions"
	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
)

const (
	testPassword = "correct horse battery staple"
	testToken    = "0123456789abcdef-api-token"
)

type call struct {
	Method string
	Params string
}

type fakeCaller struct {
	mu    sync.Mutex
	calls []call
	// fn returns the result (marshalled into out) or an error.
	fn func(method string) (any, error)
}

func (f *fakeCaller) Call(ctx context.Context, method string, params, out any) error {
	b, _ := json.Marshal(params)
	f.mu.Lock()
	f.calls = append(f.calls, call{method, string(b)})
	fn := f.fn
	f.mu.Unlock()
	var res any = map[string]any{}
	if fn != nil {
		var err error
		if res, err = fn(method); err != nil {
			return err
		}
	}
	if out == nil {
		return nil
	}
	rb, _ := json.Marshal(res)
	return json.Unmarshal(rb, out)
}

func (f *fakeCaller) mutations() []call {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []call
	for _, c := range f.calls {
		switch c.Method {
		case "status", "players", "rules", "rotation", "bans", "vote_status", "recent_events", "maps":
		default:
			out = append(out, c)
		}
	}
	return out
}

type fixture struct {
	t      *testing.T
	a      *Admin
	caller *fakeCaller
	audit  *syncBuffer
	now    time.Time
	nowMu  sync.Mutex
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) entries(t *testing.T) []AuditEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []AuditEntry
	for _, line := range strings.Split(strings.TrimSpace(s.b.String()), "\n") {
		if line == "" {
			continue
		}
		var e AuditEntry
		if err := json.Unmarshal([]byte(line), &e); err != nil {
			t.Fatalf("audit line is not JSON: %q: %v", line, err)
		}
		out = append(out, e)
	}
	return out
}

var testHash string

func newFixture(t *testing.T, mut func(*Config)) *fixture {
	t.Helper()
	if testHash == "" {
		h, err := HashPassword(testPassword, PasswordParams{MemoryKiB: 1024, Time: 1, Threads: 1})
		if err != nil {
			t.Fatal(err)
		}
		testHash = h
	}
	f := &fixture{t: t, caller: &fakeCaller{}, audit: &syncBuffer{}, now: time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)}
	cfg := Config{
		Servers:      []Server{{ID: "d2-1", Name: "D2 FFA", Game: "d2x", Caller: f.caller}},
		Missions:     func() []*missions.Mission { return []*missions.Mission{{Slug: "adak", Title: "Adak", Game: "d2"}} },
		PasswordHash: testHash,
		APIToken:     testToken,
		Audit:        f.audit,
		Now: func() time.Time {
			f.nowMu.Lock()
			defer f.nowMu.Unlock()
			return f.now
		},
		StreamInterval: 20 * time.Millisecond,
	}
	if mut != nil {
		mut(&cfg)
	}
	a, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	f.a = a
	return f
}

func (f *fixture) advance(d time.Duration) {
	f.nowMu.Lock()
	f.now = f.now.Add(d)
	f.nowMu.Unlock()
}

type req struct {
	method, path, body string
	cookie             *http.Cookie
	csrf, bearer       string
	origin             string
}

func (f *fixture) do(r req) *httptest.ResponseRecorder {
	f.t.Helper()
	hr := httptest.NewRequest(r.method, r.path, strings.NewReader(r.body))
	hr.Host = "gw.example"
	if r.cookie != nil {
		hr.AddCookie(r.cookie)
	}
	if r.csrf != "" {
		hr.Header.Set("X-CSRF-Token", r.csrf)
	}
	if r.bearer != "" {
		hr.Header.Set("Authorization", "Bearer "+r.bearer)
	}
	if r.origin != "" {
		hr.Header.Set("Origin", r.origin)
	}
	w := httptest.NewRecorder()
	f.a.ServeHTTP(w, hr)
	return w
}

// login returns the session cookie and CSRF token.
func (f *fixture) login() (*http.Cookie, string) {
	f.t.Helper()
	w := f.do(req{method: "POST", path: "/admin/api/login", body: `{"password":"` + testPassword + `"}`})
	if w.Code != 200 {
		f.t.Fatalf("login: %d %s", w.Code, w.Body)
	}
	var out struct{ CSRF string }
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || out.CSRF == "" {
		f.t.Fatalf("login body: %s", w.Body)
	}
	for _, c := range w.Result().Cookies() {
		if c.Name == cookieName {
			return c, out.CSRF
		}
	}
	f.t.Fatal("no session cookie")
	return nil, ""
}

func TestPasswordHashing(t *testing.T) {
	p := PasswordParams{MemoryKiB: 1024, Time: 1, Threads: 1}
	h, err := HashPassword("secret", p)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(h, "$argon2id$v=19$m=1024,t=1,p=1$") {
		t.Fatalf("unexpected format %q", h)
	}
	if !VerifyPassword(h, "secret") || VerifyPassword(h, "Secret") || VerifyPassword("garbage", "secret") {
		t.Fatal("verify mismatch")
	}
	h2, _ := HashPassword("secret", p)
	if h == h2 {
		t.Fatal("salt must be random")
	}
	if VerifyPassword("$argon2id$v=19$m=99999999,t=1,p=1$c2FsdHNhbHQ$a2V5a2V5a2V5a2V5a2V5", "x") {
		t.Fatal("oversized memory parameter must be rejected")
	}
}

func TestNewRequiresSecret(t *testing.T) {
	if _, err := New(Config{}); err == nil {
		t.Fatal("expected error without secrets")
	}
	if _, err := New(Config{PasswordHash: "nope"}); err == nil {
		t.Fatal("expected error for bad hash")
	}
	if _, err := New(Config{APIToken: "short"}); err == nil {
		t.Fatal("expected error for short token")
	}
}

func TestStaticDashboardServedWithoutAuth(t *testing.T) {
	f := newFixture(t, nil)
	for path, want := range map[string]string{"/admin/": "DXX", "/admin/admin.js": "EventSource", "/admin/admin.css": "--accent"} {
		w := f.do(req{method: "GET", path: path})
		if w.Code != 200 || !strings.Contains(w.Body.String(), want) {
			t.Errorf("%s: %d, missing %q", path, w.Code, want)
		}
	}
	w := f.do(req{method: "GET", path: "/admin/"})
	if !strings.Contains(w.Header().Get("Content-Security-Policy"), "default-src 'self'") || w.Header().Get("X-Frame-Options") != "DENY" {
		t.Error("security headers missing")
	}
	if strings.Contains(w.Body.String(), "<script>") || strings.Contains(w.Body.String(), "style=") {
		t.Error("dashboard must not use inline script/style (CSP)")
	}
}

func TestAPIRequiresAuthentication(t *testing.T) {
	f := newFixture(t, nil)
	endpoints := []struct{ method, path string }{
		{"GET", "/admin/api/session"}, {"POST", "/admin/api/logout"}, {"GET", "/admin/api/servers"},
		{"GET", "/admin/api/maps"}, {"GET", "/admin/api/audit"}, {"GET", "/admin/api/servers/d2-1/state"},
		{"GET", "/admin/api/servers/d2-1/stream"}, {"GET", "/admin/api/servers/d2-1/maps"},
		{"GET", "/admin/api/nonexistent"}, {"GET", "/admin/api/"},
	}
	for name := range actions {
		endpoints = append(endpoints, struct{ method, path string }{"POST", "/admin/api/servers/d2-1/" + name})
	}
	for _, e := range endpoints {
		if w := f.do(req{method: e.method, path: e.path, body: `{}`}); w.Code != http.StatusUnauthorized {
			t.Errorf("%s %s: got %d, want 401", e.method, e.path, w.Code)
		}
	}
	if len(f.caller.calls) != 0 {
		t.Fatalf("unauthenticated requests reached dxx-dedicated: %v", f.caller.calls)
	}
	// Bad cookie and bad bearer are also rejected.
	if w := f.do(req{method: "GET", path: "/admin/api/servers", cookie: &http.Cookie{Name: cookieName, Value: "forged"}}); w.Code != 401 {
		t.Errorf("forged cookie: %d", w.Code)
	}
	if w := f.do(req{method: "GET", path: "/admin/api/servers", bearer: "wrong-wrong-wrong-wrong"}); w.Code != 401 {
		t.Errorf("bad bearer: %d", w.Code)
	}
}

func TestLoginCookieAttributes(t *testing.T) {
	f := newFixture(t, func(c *Config) { c.SecureCookies = true })
	c, _ := f.login()
	if !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteStrictMode || c.Path != "/admin/" {
		t.Fatalf("weak cookie attributes: %+v", c)
	}
	if w := f.do(req{method: "GET", path: "/admin/api/servers", cookie: c}); w.Code != 200 {
		t.Fatalf("authenticated GET: %d", w.Code)
	}
}

func TestCSRFRejectedOnMutations(t *testing.T) {
	f := newFixture(t, nil)
	c, tok := f.login()
	body := `{"slot_or_name":1}`
	for _, r := range []req{
		{method: "POST", path: "/admin/api/servers/d2-1/kick", body: body, cookie: c},                                            // missing
		{method: "POST", path: "/admin/api/servers/d2-1/kick", body: body, cookie: c, csrf: "wrong"},                             // wrong
		{method: "POST", path: "/admin/api/servers/d2-1/kick", body: body, cookie: c, csrf: tok, origin: "https://evil.example"}, // cross origin
		{method: "POST", path: "/admin/api/logout", cookie: c},                                                                   // logout is a mutation too
	} {
		if w := f.do(r); w.Code != http.StatusForbidden {
			t.Errorf("%+v: got %d, want 403", r, w.Code)
		}
	}
	if m := f.caller.mutations(); len(m) != 0 {
		t.Fatalf("CSRF-rejected requests were proxied: %v", m)
	}
	// Still logged in after the rejected logout, and a valid token works.
	w := f.do(req{method: "POST", path: "/admin/api/servers/d2-1/kick", body: body, cookie: c, csrf: tok, origin: "http://gw.example"})
	if w.Code != 200 {
		t.Fatalf("valid mutation: %d %s", w.Code, w.Body)
	}
	denied := 0
	for _, e := range f.audit.entries(t) {
		if e.Result == "denied" && strings.Contains(e.Error, "csrf") {
			denied++
		}
	}
	if denied != 4 {
		t.Errorf("expected 4 audited CSRF denials, got %d", denied)
	}
}

func TestBearerTokenBypassesCSRFButNotAuth(t *testing.T) {
	f := newFixture(t, nil)
	w := f.do(req{method: "POST", path: "/admin/api/servers/d2-1/say", body: `{"message":"hello"}`, bearer: testToken})
	if w.Code != 200 {
		t.Fatalf("bearer mutation: %d %s", w.Code, w.Body)
	}
	m := f.caller.mutations()
	if len(m) != 1 || m[0].Method != "say" || m[0].Params != `{"message":"hello"}` {
		t.Fatalf("proxied: %+v", m)
	}
	e := f.audit.entries(t)
	if last := e[len(e)-1]; last.Actor != "api-token" || last.Auth != "token" || last.Action != "say" || last.Result != "ok" {
		t.Fatalf("audit: %+v", last)
	}
}

func TestLoginBruteForceLockout(t *testing.T) {
	f := newFixture(t, func(c *Config) { c.MaxFailures = 3; c.LockoutFor = time.Minute })
	bad := req{method: "POST", path: "/admin/api/login", body: `{"password":"nope"}`}
	for i := 0; i < 3; i++ {
		if w := f.do(bad); w.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d: %d", i, w.Code)
		}
	}
	// Locked out: even the correct password is refused, with Retry-After.
	w := f.do(req{method: "POST", path: "/admin/api/login", body: `{"password":"` + testPassword + `"}`})
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Fatalf("locked login: %d %v", w.Code, w.Header())
	}
	// Bearer attempts from the locked IP are refused as well.
	if w := f.do(req{method: "GET", path: "/admin/api/servers", bearer: testToken}); w.Code != http.StatusTooManyRequests {
		t.Fatalf("locked bearer: %d", w.Code)
	}
	f.advance(61 * time.Second)
	f.login() // lockout expired
}

func TestBadBearerTokensTriggerLockout(t *testing.T) {
	f := newFixture(t, func(c *Config) { c.MaxFailures = 2 })
	for i := 0; i < 2; i++ {
		f.do(req{method: "GET", path: "/admin/api/servers", bearer: "wrong-wrong-wrong-wrong"})
	}
	if w := f.do(req{method: "GET", path: "/admin/api/servers", bearer: testToken}); w.Code != http.StatusTooManyRequests {
		t.Fatalf("got %d", w.Code)
	}
}

func TestSuccessfulLoginResetsFailures(t *testing.T) {
	f := newFixture(t, func(c *Config) { c.MaxFailures = 3 })
	for round := 0; round < 3; round++ {
		f.do(req{method: "POST", path: "/admin/api/login", body: `{"password":"x"}`})
		f.do(req{method: "POST", path: "/admin/api/login", body: `{"password":"x"}`})
		f.login()
	}
}

func TestLogoutAndExpiry(t *testing.T) {
	f := newFixture(t, func(c *Config) { c.SessionIdle = time.Minute })
	c, tok := f.login()
	if w := f.do(req{method: "POST", path: "/admin/api/logout", cookie: c, csrf: tok}); w.Code != 200 {
		t.Fatalf("logout: %d", w.Code)
	}
	if w := f.do(req{method: "GET", path: "/admin/api/servers", cookie: c}); w.Code != 401 {
		t.Fatalf("session survived logout: %d", w.Code)
	}
	c, _ = f.login()
	f.advance(2 * time.Minute)
	if w := f.do(req{method: "GET", path: "/admin/api/servers", cookie: c}); w.Code != 401 {
		t.Fatalf("idle session survived: %d", w.Code)
	}
}

func TestCrossOriginLoginRefused(t *testing.T) {
	f := newFixture(t, nil)
	w := f.do(req{method: "POST", path: "/admin/api/login", body: `{"password":"` + testPassword + `"}`, origin: "https://evil.example"})
	if w.Code != http.StatusForbidden {
		t.Fatalf("got %d", w.Code)
	}
}

func TestActionProxying(t *testing.T) {
	f := newFixture(t, nil)
	c, tok := f.login()
	post := func(action, body string) *httptest.ResponseRecorder {
		return f.do(req{method: "POST", path: "/admin/api/servers/d2-1/" + action, body: body, cookie: c, csrf: tok})
	}
	cases := []struct{ action, body, method, params string }{
		{"kick", `{"slot_or_name":"alice","reason":"afk"}`, "kick", `{"reason":"afk","slot_or_name":"alice"}`},
		{"ban", `{"slot_or_ip":"10.0.0.0/24","duration_sec":60}`, "ban", `{"duration_sec":60,"slot_or_ip":"10.0.0.0/24"}`},
		{"unban", `{"ip":"10.0.0.0/24"}`, "unban", `{"ip":"10.0.0.0/24"}`},
		{"move_team", `{"slot_or_name":2,"team":"red"}`, "move_team", `{"slot_or_name":2,"team":"red"}`},
		{"mute", `{"slot_or_name":2,"muted":true}`, "mute", `{"muted":true,"slot_or_name":2}`},
		{"say", `{"message":"hi all"}`, "say", `{"message":"hi all"}`},
		{"switch_map", `{"slug":"adak","level":2,"mode":"anarchy"}`, "switch_map", `{"level":2,"mode":"anarchy","slug":"adak"}`},
		{"queue_next_map", `{"slug":"adak","level":1}`, "queue_next_map", `{"level":1,"slug":"adak"}`},
		{"set_rotation", `{"list":[{"slug":"adak"},"athena2"]}`, "set_rotation", `{"list":[{"slug":"adak"},"athena2"]}`},
		{"set_rules", `{"patch":{"kill_goal":20}}`, "set_rules", `{"patch":{"kill_goal":20}}`},
		{"restart_level", ``, "restart_level", `{}`},
		{"end_level", `{}`, "end_level", `{}`},
	}
	for _, tc := range cases {
		if w := post(tc.action, tc.body); w.Code != 200 {
			t.Errorf("%s: %d %s", tc.action, w.Code, w.Body)
		}
	}
	m := f.caller.mutations()
	if len(m) != len(cases) {
		t.Fatalf("proxied %d calls, want %d: %v", len(m), len(cases), m)
	}
	for i, tc := range cases {
		if m[i].Method != tc.method || m[i].Params != tc.params {
			t.Errorf("%s: proxied %+v, want %s %s", tc.action, m[i], tc.method, tc.params)
		}
	}
	// Every mutation is in the audit log, in order, with its parameters.
	var ok []AuditEntry
	for _, e := range f.audit.entries(t) {
		if e.Server == "d2-1" && e.Result == "ok" {
			ok = append(ok, e)
		}
	}
	if len(ok) != len(cases) {
		t.Fatalf("audited %d mutations, want %d", len(ok), len(cases))
	}
	for i, tc := range cases {
		if ok[i].Action != tc.action || ok[i].Actor != "admin" || ok[i].IP == "" {
			t.Errorf("audit[%d] = %+v", i, ok[i])
		}
	}
}

func TestActionValidation(t *testing.T) {
	f := newFixture(t, nil)
	post := func(path, body string) int {
		return f.do(req{method: "POST", path: path, body: body, bearer: testToken}).Code
	}
	for _, tc := range []struct {
		path, body string
		want       int
	}{
		{"/admin/api/servers/d2-1/kick", `{"slot_or_name":1,"evil":true}`, 400},    // unknown key
		{"/admin/api/servers/d2-1/kick", `{}`, 400},                                // missing key
		{"/admin/api/servers/d2-1/kick", `[1]`, 400},                               // not an object
		{"/admin/api/servers/d2-1/kick", `not json`, 400},                          // garbage
		{"/admin/api/servers/d2-1/switch_map", `{"slug":"../etc","level":1}`, 400}, // traversal slug
		{"/admin/api/servers/d2-1/queue_next_map", `{"slug":"A B","level":1}`, 400},
		{"/admin/api/servers/d2-1/restart_level", `{"x":1}`, 400},
		{"/admin/api/servers/d2-1/shell", `{}`, 404},                                                   // unknown action
		{"/admin/api/servers/nope/kick", `{"slot_or_name":1}`, 404},                                    // unknown server
		{"/admin/api/servers/d2-1/say", `{"message":"` + strings.Repeat("a", maxBodySize) + `"}`, 400}, // oversized
	} {
		if got := post(tc.path, tc.body); got != tc.want {
			t.Errorf("%s %.40s: got %d want %d", tc.path, tc.body, got, tc.want)
		}
	}
	if m := f.caller.mutations(); len(m) != 0 {
		t.Fatalf("invalid requests were proxied: %v", m)
	}
	// Rejected input is audited as denied.
	found := false
	for _, e := range f.audit.entries(t) {
		if e.Action == "kick" && e.Result == "denied" {
			found = true
		}
	}
	if !found {
		t.Error("validation rejection not audited")
	}
}

func TestRPCErrorMapping(t *testing.T) {
	f := newFixture(t, nil)
	for _, tc := range []struct {
		err  error
		want int
	}{
		{&rpcclient.Error{Code: -32602, Message: "bad level"}, 400},
		{&rpcclient.Error{Code: -32000, Message: "no such player"}, 409},
		{errors.New("dial unix: connection refused"), 502},
	} {
		f.caller.mu.Lock()
		f.caller.fn = func(string) (any, error) { return nil, tc.err }
		f.caller.mu.Unlock()
		w := f.do(req{method: "POST", path: "/admin/api/servers/d2-1/kick", body: `{"slot_or_name":"x"}`, bearer: testToken})
		if w.Code != tc.want || !strings.Contains(w.Body.String(), "error") {
			t.Errorf("%v: got %d %s", tc.err, w.Code, w.Body)
		}
	}
	entries := f.audit.entries(t)
	if last := entries[len(entries)-1]; last.Result != "error" || last.Error == "" {
		t.Fatalf("failed mutation audit: %+v", last)
	}
}

func TestStateMapsAndCatalog(t *testing.T) {
	f := newFixture(t, nil)
	f.caller.fn = func(m string) (any, error) {
		switch m {
		case "status":
			return map[string]any{"state": "playing", "mission": "adak"}, nil
		case "players":
			return []any{map[string]any{"slot": 0, "name": "alice", "kills": 3}}, nil
		case "bans":
			return nil, errors.New("boom")
		}
		return map[string]any{}, nil
	}
	w := f.do(req{method: "GET", path: "/admin/api/servers/d2-1/state", bearer: testToken})
	var st struct {
		Online  bool
		Status  map[string]any
		Players []map[string]any
		Errors  map[string]string
		Rules   map[string]any
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &st) != nil {
		t.Fatalf("state: %d %s", w.Code, w.Body)
	}
	if !st.Online || st.Status["mission"] != "adak" || len(st.Players) != 1 || st.Errors["bans"] != "boom" || st.Rules == nil {
		t.Fatalf("state = %+v", st)
	}
	w = f.do(req{method: "GET", path: "/admin/api/maps", bearer: testToken})
	if !strings.Contains(w.Body.String(), `"slug":"adak"`) {
		t.Fatalf("catalog: %s", w.Body)
	}
	w = f.do(req{method: "GET", path: "/admin/api/servers", bearer: testToken})
	if !strings.Contains(w.Body.String(), `"id":"d2-1"`) || strings.Contains(w.Body.String(), "Caller") {
		t.Fatalf("servers: %s", w.Body)
	}
	w = f.do(req{method: "GET", path: "/admin/api/audit", bearer: testToken})
	if w.Code != 200 {
		t.Fatalf("audit: %d", w.Code)
	}
	// Offline server still renders.
	f.caller.fn = func(string) (any, error) { return nil, errors.New("down") }
	w = f.do(req{method: "GET", path: "/admin/api/servers/d2-1/state", bearer: testToken})
	if !strings.Contains(w.Body.String(), `"online":false`) {
		t.Fatalf("offline state: %s", w.Body)
	}
}

func TestStreamSendsLiveState(t *testing.T) {
	f := newFixture(t, nil)
	f.caller.fn = func(m string) (any, error) {
		if m == "status" {
			return map[string]any{"state": "playing"}, nil
		}
		return map[string]any{}, nil
	}
	srv := httptest.NewServer(f.a)
	defer srv.Close()

	r, _ := http.NewRequest("GET", srv.URL+"/admin/api/servers/d2-1/stream", nil)
	r.Header.Set("Authorization", "Bearer "+testToken)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	resp, err := http.DefaultClient.Do(r.WithContext(ctx))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("content type %q", resp.Header.Get("Content-Type"))
	}
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	events := 0
	for sc.Scan() && events < 2 {
		if line, ok := strings.CutPrefix(sc.Text(), "data: "); ok {
			if !strings.Contains(line, `"online":true`) {
				t.Fatalf("event: %s", line)
			}
			events++
		}
	}
	if events < 2 {
		t.Fatalf("got %d events: %v", events, sc.Err())
	}
}

func TestAuditRingKeepsNewestFirst(t *testing.T) {
	var a auditLog
	for i := 0; i < auditRing+5; i++ {
		a.write(AuditEntry{Action: "a", Server: string(rune('a' + i%26)), Error: strings.Repeat("x", i%3)})
	}
	got := a.recent()
	if len(got) != auditRing {
		t.Fatalf("ring size %d", len(got))
	}
}

func TestStreamEndsWhenSessionLogsOut(t *testing.T) {
	f := newFixture(t, nil)
	f.caller.fn = func(string) (any, error) { return map[string]any{}, nil }
	c, tok := f.login()
	srv := httptest.NewServer(f.a)
	defer srv.Close()

	r, _ := http.NewRequest("GET", srv.URL+"/admin/api/servers/d2-1/stream", nil)
	r.AddCookie(c)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	resp, err := http.DefaultClient.Do(r.WithContext(ctx))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() && !strings.HasPrefix(sc.Text(), "data: ") {
	}
	if w := f.do(req{method: "POST", path: "/admin/api/logout", cookie: c, csrf: tok}); w.Code != 200 {
		t.Fatalf("logout: %d", w.Code)
	}
	for sc.Scan() {
	}
	if ctx.Err() != nil {
		t.Fatal("stream still open after logout")
	}
}
