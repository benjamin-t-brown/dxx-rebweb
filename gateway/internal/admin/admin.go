// Package admin implements the Web Admin dashboard and its JSON API.
//
// Every /admin/api/ route requires either a session cookie (HttpOnly,
// SameSite=Strict, with a per-session CSRF token required on mutations) or a
// bearer API token.  Mutations are proxied to dxx-dedicated over JSON-RPC and
// recorded in a structured audit log.
package admin

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/dxx-rebirth/dxx-gateway/internal/bans"
	"github.com/dxx-rebirth/dxx-gateway/internal/missions"
	"github.com/dxx-rebirth/dxx-gateway/internal/replays"
	"github.com/dxx-rebirth/dxx-gateway/web"
)

// Caller is the part of rpcclient.Client the admin API needs.
type Caller interface {
	Call(ctx context.Context, method string, params, out any) error
}

// Server is one administrable dxx-dedicated.
type Server struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Game   string `json:"game,omitempty"`
	Caller Caller `json:"-"`
}

// Passwords manages per-server join passwords (see joinauth.Store).
type Passwords interface {
	Required(id string) bool
	SetPassword(id, password string) error
}

// Config configures the admin handler.  At least one of PasswordHash and
// APIToken must be set.
type Config struct {
	Servers []Server
	// Source lists servers added at runtime (spawned rooms).  It is consulted
	// on every request, so servers appear and disappear without a restart.
	Source func() []Server
	// Passwords exposes and changes join passwords.  Nil disables the
	// password endpoint.
	Passwords Passwords
	// Bans is the gateway-wide ban table.  Nil disables the ban endpoints.
	Bans *bans.Table
	// Missions returns the validated mission catalog.
	Missions func() []*missions.Mission
	// Replays is the gateway replay library.  Nil disables the replay admin
	// endpoints and card.
	Replays *replays.Store
	// PasswordHash is an Argon2id PHC string (see HashPassword).
	PasswordHash string
	// APIToken is an optional bearer token for CLI/automation use.
	APIToken string
	// Audit receives one JSON line per audited action (nil = memory only).
	Audit io.Writer
	// SecureCookies marks the session cookie Secure (set when served over TLS).
	SecureCookies bool
	// ClientIP returns the peer address used for rate limiting and auditing.
	ClientIP func(*http.Request) string

	MaxFailures    int           // failed logins before lockout (default 5)
	FailWindow     time.Duration // window failures are counted in (default 10m)
	LockoutFor     time.Duration // lockout duration (default 15m)
	SessionTTL     time.Duration // absolute session lifetime (default 8h)
	SessionIdle    time.Duration // idle session timeout (default 1h)
	StreamInterval time.Duration // SSE push interval (default 2s)
	Now            func() time.Time
}

// Admin is the admin HTTP handler.
type Admin struct {
	cfg      Config
	servers  map[string]Server
	tokenSum [32]byte
	hasToken bool
	sessions *sessionStore
	limiter  *failLimiter
	audit    *auditLog
	mux      *http.ServeMux
	login    chan struct{} // bounds concurrent Argon2 work
}

const (
	cookieName = "dxx_admin_session"
	cookiePath = "/admin/"
)

// New validates cfg and builds the handler.
func New(cfg Config) (*Admin, error) {
	if cfg.PasswordHash == "" && cfg.APIToken == "" {
		return nil, errors.New("admin: a password hash or API token is required")
	}
	if cfg.PasswordHash != "" {
		if _, err := parseHash(cfg.PasswordHash); err != nil {
			return nil, err
		}
	}
	if cfg.APIToken != "" && len(cfg.APIToken) < 16 {
		return nil, errors.New("admin: API token must be at least 16 characters")
	}
	if cfg.MaxFailures <= 0 {
		cfg.MaxFailures = 5
	}
	if cfg.FailWindow <= 0 {
		cfg.FailWindow = 10 * time.Minute
	}
	if cfg.LockoutFor <= 0 {
		cfg.LockoutFor = 15 * time.Minute
	}
	if cfg.SessionTTL <= 0 {
		cfg.SessionTTL = 8 * time.Hour
	}
	if cfg.SessionIdle <= 0 {
		cfg.SessionIdle = time.Hour
	}
	if cfg.StreamInterval <= 0 {
		cfg.StreamInterval = 2 * time.Second
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.ClientIP == nil {
		cfg.ClientIP = func(r *http.Request) string {
			h, _, err := net.SplitHostPort(r.RemoteAddr)
			if err != nil {
				return r.RemoteAddr
			}
			return h
		}
	}
	a := &Admin{
		cfg:      cfg,
		servers:  map[string]Server{},
		sessions: &sessionStore{ttl: cfg.SessionTTL, idle: cfg.SessionIdle, sessions: map[[32]byte]*session{}},
		limiter:  &failLimiter{max: cfg.MaxFailures, window: cfg.FailWindow, lockout: cfg.LockoutFor, failures: map[string]*failState{}},
		audit:    &auditLog{w: cfg.Audit},
		login:    make(chan struct{}, 4),
	}
	if cfg.APIToken != "" {
		a.tokenSum, a.hasToken = sha256.Sum256([]byte(cfg.APIToken)), true
	}
	for _, s := range cfg.Servers {
		if s.ID == "" || s.Caller == nil {
			return nil, errors.New("admin: server needs an id and a caller")
		}
		a.servers[s.ID] = s
	}
	a.routes()
	return a, nil
}

// Register mounts the admin site and API on mux.
func (a *Admin) Register(mux *http.ServeMux) {
	mux.Handle("/admin/", a)
	mux.HandleFunc("/admin", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/admin/", http.StatusMovedPermanently)
	})
}

// ServeHTTP serves /admin/ paths (usable directly as a separate listener's handler).
func (a *Admin) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
	if r.URL.Path == "/admin" {
		http.Redirect(w, r, "/admin/", http.StatusMovedPermanently)
		return
	}
	a.mux.ServeHTTP(w, r)
}

func (a *Admin) routes() {
	sub, _ := fs.Sub(web.Admin, "admin")
	a.mux = http.NewServeMux()
	files := http.StripPrefix("/admin/", http.FileServerFS(sub))
	a.mux.HandleFunc("/admin/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		files.ServeHTTP(w, r)
	})

	a.mux.HandleFunc("POST /admin/api/login", a.handleLogin)
	a.mux.HandleFunc("POST /admin/api/logout", a.guard(a.handleLogout))
	a.mux.HandleFunc("GET /admin/api/session", a.guard(a.handleSession))
	a.mux.HandleFunc("GET /admin/api/servers", a.guard(a.handleServers))
	a.mux.HandleFunc("GET /admin/api/maps", a.guard(a.handleCatalog))
	a.mux.HandleFunc("GET /admin/api/audit", a.guard(a.handleAudit))
	a.mux.HandleFunc("GET /admin/api/servers/{id}/state", a.guard(a.handleState))
	a.mux.HandleFunc("GET /admin/api/servers/{id}/stream", a.guard(a.handleStream))
	a.mux.HandleFunc("GET /admin/api/servers/{id}/maps", a.guard(a.handleServerMaps))
	a.mux.HandleFunc("POST /admin/api/servers/{id}/password", a.guard(a.handlePassword))
	a.mux.HandleFunc("GET /admin/api/replays", a.guard(a.handleReplays))
	a.mux.HandleFunc("DELETE /admin/api/replays/{id}", a.guard(a.handleDeleteReplay))
	a.mux.HandleFunc("POST /admin/api/replays/prune", a.guard(a.handlePruneReplays))
	a.mux.HandleFunc("GET /admin/api/bans", a.guard(a.handleBans))
	a.mux.HandleFunc("POST /admin/api/bans", a.guard(a.handleAddBan))
	a.mux.HandleFunc("DELETE /admin/api/bans/{id}", a.guard(a.handleRemoveBan))
	a.mux.HandleFunc("POST /admin/api/servers/{id}/{action}", a.guard(a.handleAction))
	// Anything else under the API is an authenticated 404, never a static file.
	a.mux.HandleFunc("/admin/api/", a.guard(func(w http.ResponseWriter, r *http.Request, p *principal) {
		writeErr(w, http.StatusNotFound, "not found")
	}))
}

type principal struct {
	actor string
	kind  string // "session" or "token"
	csrf  string
	ip    string
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

// sameOrigin rejects cross-site browser requests that carry an Origin header.
func sameOrigin(r *http.Request) bool {
	o := r.Header.Get("Origin")
	if o == "" {
		return true
	}
	u, err := url.Parse(o)
	return err == nil && u.Host == r.Host
}

func isMutation(r *http.Request) bool {
	return r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions
}

// guard enforces authentication and, for cookie sessions, CSRF on mutations.
func (a *Admin) guard(h func(http.ResponseWriter, *http.Request, *principal)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		now, ip := a.cfg.Now(), a.cfg.ClientIP(r)
		if d, locked := a.limiter.blocked(ip, now); locked {
			w.Header().Set("Retry-After", strconv.Itoa(int(d.Seconds())+1))
			writeErr(w, http.StatusTooManyRequests, "too many failed attempts")
			return
		}
		var p *principal
		if auth := r.Header.Get("Authorization"); auth != "" {
			tok, ok := strings.CutPrefix(auth, "Bearer ")
			if ok && a.hasToken {
				sum := sha256.Sum256([]byte(tok))
				if constEq(string(sum[:]), string(a.tokenSum[:])) {
					p = &principal{actor: "api-token", kind: "token", ip: ip}
				}
			}
			if p == nil {
				a.limiter.fail(ip, now)
				a.audit.write(AuditEntry{Time: now, Actor: "unknown", Auth: "none", IP: ip, Action: "auth", Result: "denied", Error: "bad bearer token"})
				writeErr(w, http.StatusUnauthorized, "unauthorized")
				return
			}
		} else if c, err := r.Cookie(cookieName); err == nil {
			if csrf, ok := a.sessions.lookup(c.Value, now); ok {
				p = &principal{actor: "admin", kind: "session", csrf: csrf, ip: ip}
			}
		}
		if p == nil {
			writeErr(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		if p.kind == "session" && isMutation(r) {
			if !sameOrigin(r) || !constEq(r.Header.Get("X-CSRF-Token"), p.csrf) {
				a.audit.write(AuditEntry{Time: now, Actor: p.actor, Auth: p.kind, IP: ip, Action: r.Method + " " + r.URL.Path, Result: "denied", Error: "csrf check failed"})
				writeErr(w, http.StatusForbidden, "csrf token missing or invalid")
				return
			}
		}
		h(w, r, p)
	}
}

func (a *Admin) handleLogin(w http.ResponseWriter, r *http.Request) {
	now, ip := a.cfg.Now(), a.cfg.ClientIP(r)
	if !sameOrigin(r) {
		writeErr(w, http.StatusForbidden, "cross-origin login refused")
		return
	}
	if d, locked := a.limiter.blocked(ip, now); locked {
		w.Header().Set("Retry-After", strconv.Itoa(int(d.Seconds())+1))
		a.audit.write(AuditEntry{Time: now, Actor: "unknown", Auth: "none", IP: ip, Action: "login", Result: "denied", Error: "locked out"})
		writeErr(w, http.StatusTooManyRequests, "too many failed attempts")
		return
	}
	var body struct {
		Password string `json:"password"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4<<10)
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || a.cfg.PasswordHash == "" {
		writeErr(w, http.StatusBadRequest, "bad request")
		return
	}
	select {
	case a.login <- struct{}{}:
		defer func() { <-a.login }()
	case <-r.Context().Done():
		return
	}
	if !VerifyPassword(a.cfg.PasswordHash, body.Password) {
		a.limiter.fail(ip, now)
		a.audit.write(AuditEntry{Time: now, Actor: "unknown", Auth: "none", IP: ip, Action: "login", Result: "denied", Error: "bad password"})
		writeErr(w, http.StatusUnauthorized, "invalid credentials")
		return
	}
	a.limiter.success(ip)
	cookie, csrf, err := a.sessions.create(now)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "internal error")
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name: cookieName, Value: cookie, Path: cookiePath, HttpOnly: true, Secure: a.cfg.SecureCookies,
		SameSite: http.SameSiteStrictMode, MaxAge: int(a.cfg.SessionTTL.Seconds()),
	})
	a.audit.write(AuditEntry{Time: now, Actor: "admin", Auth: "session", IP: ip, Action: "login", Result: "ok"})
	writeJSON(w, http.StatusOK, map[string]string{"csrf": csrf})
}

func (a *Admin) handleLogout(w http.ResponseWriter, r *http.Request, p *principal) {
	if c, err := r.Cookie(cookieName); err == nil {
		a.sessions.destroy(c.Value)
	}
	http.SetCookie(w, &http.Cookie{
		Name: cookieName, Value: "", Path: cookiePath, HttpOnly: true, Secure: a.cfg.SecureCookies,
		SameSite: http.SameSiteStrictMode, MaxAge: -1,
	})
	a.audit.write(AuditEntry{Time: a.cfg.Now(), Actor: p.actor, Auth: p.kind, IP: p.ip, Action: "logout", Result: "ok"})
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *Admin) handleSession(w http.ResponseWriter, r *http.Request, p *principal) {
	writeJSON(w, http.StatusOK, map[string]string{"actor": p.actor, "auth": p.kind, "csrf": p.csrf})
}
