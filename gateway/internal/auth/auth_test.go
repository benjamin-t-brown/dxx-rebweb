package auth

import (
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

// snowflake builds a Discord user ID whose embedded creation time is ms.
func snowflake(created time.Time) string {
	ms := created.UnixMilli() - discordEpoch
	n := new(big.Int).Lsh(big.NewInt(ms), 22)
	n.Add(n, big.NewInt(1234))
	return n.String()
}

func oauthServer(t *testing.T, userID, username string) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			t.Error(err)
		}
		if r.Form.Get("code") != "good-code" || r.Form.Get("client_secret") != "secret" {
			http.Error(w, "bad code", http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"access_token": "access-1", "token_type": "Bearer"})
	})
	mux.HandleFunc("/user", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer access-1" {
			http.Error(w, "bad token", http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"id": userID, "username": username})
	})
	s := httptest.NewServer(mux)
	t.Cleanup(s.Close)
	return s
}

func newTestGate(t *testing.T, srv *httptest.Server, minAge time.Duration) *Gate {
	t.Helper()
	g, err := New(Config{
		ClientID: "client", ClientSecret: "secret", RedirectURL: "https://play.test/auth/discord/callback",
		MinAccountAge: minAge,
		AuthURL:       "https://discord.test/authorize",
		TokenURL:      srv.URL + "/token",
		UserURL:       srv.URL + "/user",
	})
	if err != nil {
		t.Fatal(err)
	}
	return g
}

func TestUnconfiguredGateIsOff(t *testing.T) {
	g, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	if g.Enabled() {
		t.Fatal("empty config enabled the gate")
	}
	mux := http.NewServeMux()
	g.Register(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/auth/discord/login", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("routes mounted while off: %d", rec.Code)
	}
	if g.Required("room-1") || g.Allowed(httptest.NewRequest("GET", "/", nil)) {
		t.Fatal("unconfigured gate enforced something")
	}
	if _, err := New(Config{ClientID: "only"}); err == nil {
		t.Fatal("partial config accepted")
	}
}

func TestOAuthFlow(t *testing.T) {
	created := time.Date(2020, 5, 1, 0, 0, 0, 0, time.UTC)
	srv := oauthServer(t, snowflake(created), "pilot")
	g := newTestGate(t, srv, 30*24*time.Hour)
	if !g.Enabled() {
		t.Fatal("gate not enabled")
	}
	mux := http.NewServeMux()
	g.Register(mux)

	// Login redirects to the consent page with a state nonce cookie.
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/auth/discord/login?next=%2F%3Froom%3Droom-1", nil))
	if rec.Code != http.StatusTemporaryRedirect {
		t.Fatalf("login: %d", rec.Code)
	}
	loc, err := url.Parse(rec.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	stateParam := loc.Query().Get("state")
	if loc.Host != "discord.test" || stateParam == "" || loc.Query().Get("scope") != "identify" {
		t.Fatalf("location: %s", loc)
	}
	var stateCookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == stateCookieName {
			stateCookie = c
		}
	}
	if stateCookie == nil {
		t.Fatal("no state cookie")
	}

	// Callback verifies state, exchanges the code and sets the login cookie.
	cb := httptest.NewRequest("GET", "/auth/discord/callback?code=good-code&state="+url.QueryEscape(stateParam), nil)
	cb.AddCookie(stateCookie)
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, cb)
	if rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != "/?room=room-1" {
		t.Fatalf("callback: %d %q", rec.Code, rec.Header().Get("Location"))
	}
	var login *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == LoginCookieName {
			login = c
		}
	}
	if login == nil || !login.HttpOnly {
		t.Fatalf("login cookie: %+v", login)
	}

	req := httptest.NewRequest("GET", "/", nil)
	req.AddCookie(login)
	s, ok := g.Verified(req)
	if !ok || s.UserID == "" || s.Username != "pilot" {
		t.Fatalf("verified: %+v %v", s, ok)
	}
	if !g.Allowed(req) {
		t.Fatal("Allowed rejected a login")
	}

	// Tampering with the cookie fails.
	bad := httptest.NewRequest("GET", "/", nil)
	bad.AddCookie(&http.Cookie{Name: LoginCookieName, Value: login.Value + "00"})
	if _, ok := g.Verified(bad); ok {
		t.Fatal("tampered login accepted")
	}
}

func TestMinAccountAge(t *testing.T) {
	srv := oauthServer(t, snowflake(time.Now().Add(-time.Hour)), "newbie")
	g := newTestGate(t, srv, 30*24*time.Hour)
	mux := http.NewServeMux()
	g.Register(mux)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/auth/discord/login", nil))
	var stateCookie *http.Cookie
	loc, _ := url.Parse(rec.Header().Get("Location"))
	for _, c := range rec.Result().Cookies() {
		if c.Name == stateCookieName {
			stateCookie = c
		}
	}
	cb := httptest.NewRequest("GET", "/auth/discord/callback?code=good-code&state="+url.QueryEscape(loc.Query().Get("state")), nil)
	cb.AddCookie(stateCookie)
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, cb)
	if rec.Code != http.StatusSeeOther || !strings.Contains(rec.Header().Get("Location"), "login=too_young") {
		t.Fatalf("young account: %d %q", rec.Code, rec.Header().Get("Location"))
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == LoginCookieName {
			t.Fatal("young account got a login cookie")
		}
	}
}

func TestStateAndNextSafety(t *testing.T) {
	srv := oauthServer(t, snowflake(time.Now().Add(-1000*time.Hour)), "pilot")
	g := newTestGate(t, srv, 0)
	mux := http.NewServeMux()
	g.Register(mux)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/auth/discord/callback?code=good-code&state=wrong", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("bad state: %d", rec.Code)
	}
	for _, next := range []string{"", "https://evil.test/", "//evil.test/", `/\\evil`} {
		if got := safeNext(next); got != "/" {
			t.Fatalf("safeNext(%q) = %q", next, got)
		}
	}
	if got := safeNext("/?room=room-1"); got != "/?room=room-1" {
		t.Fatalf("safeNext local = %q", got)
	}
}

func TestAccountCreated(t *testing.T) {
	created := time.Date(2018, 3, 4, 5, 6, 7, 0, time.UTC)
	got, err := AccountCreated(snowflake(created))
	if err != nil {
		t.Fatal(err)
	}
	if got.UnixMilli() != created.UnixMilli() {
		t.Fatalf("created %v want %v", got, created)
	}
	if _, err := AccountCreated("nope"); err == nil {
		t.Fatal("malformed id accepted")
	}
}
