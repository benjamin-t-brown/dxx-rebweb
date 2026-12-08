// Package auth is the optional Discord OAuth2 account gate.
//
// When it is unconfigured the gate is completely off: no route is mounted, no
// cookie is read or written and every server stays zero-login.  When the
// operator supplies a client id and secret, /auth/discord/login starts the
// OAuth2 authorization-code flow, /auth/discord/callback verifies the account
// and stores a signed login cookie, and any server or room marked
// "require_login" refuses game, lobby and join-authentication requests that
// carry no verified login.
package auth

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// LoginCookieName holds the signed, verified account.
const LoginCookieName = "dxx_login"

const (
	stateCookieName = "dxx_oauth_state"
	defaultAuthURL  = "https://discord.com/api/oauth2/authorize"
	defaultTokenURL = "https://discord.com/api/oauth2/token"
	defaultUserURL  = "https://discord.com/api/users/@me"
	defaultTTL      = 7 * 24 * time.Hour
	stateTTL        = 10 * time.Minute
	// discordEpoch is the snowflake epoch, 2015-01-01T00:00:00Z in ms.
	discordEpoch = int64(1420070400000)
)

// Config configures the OAuth2 gate.  ClientID, ClientSecret and RedirectURL
// all being present enables it.
type Config struct {
	ClientID     string
	ClientSecret string
	RedirectURL  string
	// MinAccountAge refuses accounts younger than this.  Zero accepts any.
	MinAccountAge time.Duration
	SecureCookies bool
	SessionTTL    time.Duration
	// AuthURL, TokenURL and UserURL default to Discord's endpoints.
	AuthURL  string
	TokenURL string
	UserURL  string
	HTTP     *http.Client
	Now      func() time.Time
}

// User is the verified Discord account.
type User struct {
	ID        string
	Username  string
	CreatedAt time.Time
}

// Session is the verified login stored in the cookie.
type Session struct {
	UserID    string    `json:"u"`
	Username  string    `json:"n"`
	CreatedAt time.Time `json:"c"`
	Expires   time.Time `json:"e"`
}

type state struct {
	Nonce   string    `json:"s"`
	Next    string    `json:"n"`
	Expires time.Time `json:"e"`
}

// Gate is the login state and HTTP handlers.  It is safe for concurrent use.
type Gate struct {
	cfg Config
	key []byte

	mu       sync.Mutex
	required map[string]bool
}

// New validates cfg.  A partial configuration is an error, so an operator
// cannot think the gate is on when it silently is not.
func New(cfg Config) (*Gate, error) {
	enabled := cfg.ClientID != "" || cfg.ClientSecret != "" || cfg.RedirectURL != ""
	if enabled && (cfg.ClientID == "" || cfg.ClientSecret == "" || cfg.RedirectURL == "") {
		return nil, errors.New("auth: client_id, client_secret and redirect_url must all be set")
	}
	if cfg.MinAccountAge < 0 {
		return nil, errors.New("auth: minimum account age cannot be negative")
	}
	if cfg.SessionTTL <= 0 {
		cfg.SessionTTL = defaultTTL
	}
	if cfg.AuthURL == "" {
		cfg.AuthURL = defaultAuthURL
	}
	if cfg.TokenURL == "" {
		cfg.TokenURL = defaultTokenURL
	}
	if cfg.UserURL == "" {
		cfg.UserURL = defaultUserURL
	}
	if cfg.HTTP == nil {
		cfg.HTTP = &http.Client{Timeout: 10 * time.Second}
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	// Derive a per-process signing key.  The OAuth client secret is stable, so
	// the login cookie survives a restart without another shared secret.
	sum := sha256.Sum256([]byte("dxx-login\x00" + cfg.ClientSecret))
	return &Gate{cfg: cfg, key: sum[:], required: map[string]bool{}}, nil
}

// Enabled reports whether the gate is configured.
func (g *Gate) Enabled() bool { return g != nil && g.cfg.ClientID != "" }

// MinAccountAge reports the configured minimum.
func (g *Gate) MinAccountAge() time.Duration {
	if g == nil {
		return 0
	}
	return g.cfg.MinAccountAge
}

// SetRequired marks a server or room id as requiring a verified login.
func (g *Gate) SetRequired(id string, required bool) {
	if g == nil || id == "" {
		return
	}
	g.mu.Lock()
	if required {
		g.required[id] = true
	} else {
		delete(g.required, id)
	}
	g.mu.Unlock()
}

// Required reports whether id requires a verified login.
func (g *Gate) Required(id string) bool {
	if g == nil {
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.required[id]
}

func (g *Gate) sign(data []byte) []byte {
	m := hmac.New(sha256.New, g.key)
	m.Write(data)
	return m.Sum(nil)
}

func (g *Gate) encode(v any) (string, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b) + "." + hex.EncodeToString(g.sign(b)), nil
}

func (g *Gate) decode(value string, v any) bool {
	body, sig, ok := strings.Cut(value, ".")
	if !ok {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(body)
	if err != nil {
		return false
	}
	got, err := hex.DecodeString(sig)
	if err != nil || subtle.ConstantTimeCompare(got, g.sign(raw)) != 1 {
		return false
	}
	return json.Unmarshal(raw, v) == nil
}

// Verified returns the request's login when it is valid, unexpired and meets
// the configured minimum account age.
func (g *Gate) Verified(r *http.Request) (*Session, bool) {
	if !g.Enabled() || r == nil {
		return nil, false
	}
	ck, err := r.Cookie(LoginCookieName)
	if err != nil {
		return nil, false
	}
	var s Session
	if !g.decode(ck.Value, &s) || s.UserID == "" || !s.Expires.After(g.cfg.Now()) {
		return nil, false
	}
	if age := g.cfg.Now().Sub(s.CreatedAt); g.cfg.MinAccountAge > 0 && age < g.cfg.MinAccountAge {
		return nil, false
	}
	return &s, true
}

// Allowed reports whether a request that requires a login carries one.
func (g *Gate) Allowed(r *http.Request) bool {
	if !g.Enabled() {
		return false
	}
	_, ok := g.Verified(r)
	return ok
}

// LoginURL is the page that starts the flow, carrying the page to return to.
func (g *Gate) LoginURL(next string) string {
	return "/auth/discord/login?next=" + url.QueryEscape(safeNext(next))
}

// Register mounts the gate's routes on mux.
func (g *Gate) Register(mux *http.ServeMux) {
	if !g.Enabled() {
		return
	}
	mux.HandleFunc("GET /auth/discord/login", g.handleLogin)
	mux.HandleFunc("GET /auth/discord/callback", g.handleCallback)
	mux.HandleFunc("GET /auth/session", g.handleSession)
	mux.HandleFunc("POST /auth/logout", g.handleLogout)
}

// safeNext keeps only local paths, so the callback never becomes an open
// redirect.
func safeNext(next string) string {
	if next == "" || next[0] != '/' || strings.HasPrefix(next, "//") || strings.Contains(next, "\\") {
		return "/"
	}
	return next
}

func (g *Gate) handleLogin(w http.ResponseWriter, r *http.Request) {
	nonce, err := randomHex(16)
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	next := safeNext(r.URL.Query().Get("next"))
	value, err := g.encode(state{Nonce: nonce, Next: next, Expires: g.cfg.Now().Add(stateTTL)})
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name: stateCookieName, Value: value, Path: "/auth/", HttpOnly: true,
		Secure: g.cfg.SecureCookies, SameSite: http.SameSiteLaxMode, MaxAge: int(stateTTL.Seconds()),
	})
	q := url.Values{
		"client_id":     {g.cfg.ClientID},
		"redirect_uri":  {g.cfg.RedirectURL},
		"response_type": {"code"},
		"scope":         {"identify"},
		"state":         {nonce},
	}
	http.Redirect(w, r, g.cfg.AuthURL+"?"+q.Encode(), http.StatusTemporaryRedirect)
}

func (g *Gate) handleCallback(w http.ResponseWriter, r *http.Request) {
	ck, err := r.Cookie(stateCookieName)
	var st state
	if err != nil || !g.decode(ck.Value, &st) || !st.Expires.After(g.cfg.Now()) ||
		subtle.ConstantTimeCompare([]byte(st.Nonce), []byte(r.URL.Query().Get("state"))) != 1 {
		http.Error(w, "login state is missing, invalid or expired; start again", http.StatusBadRequest)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: stateCookieName, Value: "", Path: "/auth/", MaxAge: -1, HttpOnly: true, Secure: g.cfg.SecureCookies})
	next := safeNext(st.Next)
	fail := func(reason string) {
		http.Redirect(w, r, addQuery(next, "login", reason), http.StatusSeeOther)
	}
	if e := r.URL.Query().Get("error"); e != "" {
		fail("cancelled")
		return
	}
	code := r.URL.Query().Get("code")
	if code == "" {
		fail("failed")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	access, err := g.exchange(ctx, code)
	if err != nil {
		fail("failed")
		return
	}
	user, err := g.fetchUser(ctx, access)
	if err != nil {
		fail("failed")
		return
	}
	now := g.cfg.Now()
	if g.cfg.MinAccountAge > 0 && now.Sub(user.CreatedAt) < g.cfg.MinAccountAge {
		fail("too_young")
		return
	}
	s := Session{UserID: user.ID, Username: user.Username, CreatedAt: user.CreatedAt, Expires: now.Add(g.cfg.SessionTTL)}
	value, err := g.encode(s)
	if err != nil {
		fail("failed")
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name: LoginCookieName, Value: value, Path: "/", HttpOnly: true,
		Secure: g.cfg.SecureCookies, SameSite: http.SameSiteLaxMode, MaxAge: int(g.cfg.SessionTTL.Seconds()),
	})
	http.Redirect(w, r, next, http.StatusSeeOther)
}

func addQuery(path, key, value string) string {
	u, err := url.Parse(path)
	if err != nil {
		return "/"
	}
	q := u.Query()
	q.Set(key, value)
	u.RawQuery = q.Encode()
	return u.RequestURI()
}

type tokenReply struct {
	AccessToken string `json:"access_token"`
	TokenType   string `json:"token_type"`
}

func (g *Gate) exchange(ctx context.Context, code string) (string, error) {
	form := url.Values{
		"client_id":     {g.cfg.ClientID},
		"client_secret": {g.cfg.ClientSecret},
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {g.cfg.RedirectURL},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, g.cfg.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	resp, err := g.cfg.HTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("auth: token exchange: HTTP %d", resp.StatusCode)
	}
	var tr tokenReply
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&tr); err != nil {
		return "", err
	}
	if tr.AccessToken == "" {
		return "", errors.New("auth: token exchange returned no access token")
	}
	return tr.AccessToken, nil
}

type userReply struct {
	ID       string `json:"id"`
	Username string `json:"username"`
	// Verified is Discord's email-verification flag, but it is only present
	// with the email scope.  The account itself is a verified Discord account.
}

func (g *Gate) fetchUser(ctx context.Context, access string) (*User, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, g.cfg.UserURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+access)
	resp, err := g.cfg.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("auth: user lookup: HTTP %d", resp.StatusCode)
	}
	var ur userReply
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&ur); err != nil {
		return nil, err
	}
	if ur.ID == "" || ur.Username == "" {
		return nil, errors.New("auth: user lookup returned no account")
	}
	created, err := AccountCreated(ur.ID)
	if err != nil {
		return nil, err
	}
	return &User{ID: ur.ID, Username: ur.Username, CreatedAt: created}, nil
}

// AccountCreated derives a Discord account's creation time from its snowflake
// ID (the high 42 bits are milliseconds since the Discord epoch).
func AccountCreated(id string) (time.Time, error) {
	n, ok := new(big.Int).SetString(id, 10)
	if !ok || n.Sign() <= 0 || n.BitLen() > 64 {
		return time.Time{}, errors.New("auth: malformed Discord user id")
	}
	ms := new(big.Int).Rsh(n, 22).Int64()
	return time.UnixMilli(discordEpoch + ms).UTC(), nil
}

// AccountAge is the age of the account at now.
func (g *Gate) AccountAge(s *Session) time.Duration {
	if s == nil {
		return 0
	}
	return g.cfg.Now().Sub(s.CreatedAt)
}

func (g *Gate) handleSession(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	out := map[string]any{
		"enabled":     g.Enabled(),
		"verified":    false,
		"min_age_sec": int64(g.cfg.MinAccountAge / time.Second),
	}
	if s, ok := g.Verified(r); ok {
		out["verified"] = true
		out["user"] = s.UserID
		out["username"] = s.Username
		out["account_age_sec"] = int64(g.AccountAge(s) / time.Second)
	}
	_ = json.NewEncoder(w).Encode(out)
}

func (g *Gate) handleLogout(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name: LoginCookieName, Value: "", Path: "/", MaxAge: -1, HttpOnly: true,
		Secure: g.cfg.SecureCookies, SameSite: http.SameSiteLaxMode,
	})
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write([]byte(`{"ok":true}` + "\n"))
}

func randomHex(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}
