package admin

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"sync"
	"time"
)

type session struct {
	csrf    string
	expires time.Time
	last    time.Time
}

const maxSessions = 64

// sessionStore keeps sessions keyed by the SHA-256 of the cookie value, so a
// memory disclosure does not yield usable cookies.
type sessionStore struct {
	mu       sync.Mutex
	ttl      time.Duration
	idle     time.Duration
	sessions map[[32]byte]*session
}

func newToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func (s *sessionStore) create(now time.Time) (cookie, csrf string, err error) {
	if cookie, err = newToken(); err != nil {
		return
	}
	if csrf, err = newToken(); err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for k, v := range s.sessions {
		if now.After(v.expires) || now.Sub(v.last) > s.idle {
			delete(s.sessions, k)
		}
	}
	if len(s.sessions) >= maxSessions { // evict the stalest
		var oldest [32]byte
		var ot time.Time
		for k, v := range s.sessions {
			if ot.IsZero() || v.last.Before(ot) {
				oldest, ot = k, v.last
			}
		}
		delete(s.sessions, oldest)
	}
	s.sessions[sha256.Sum256([]byte(cookie))] = &session{csrf: csrf, expires: now.Add(s.ttl), last: now}
	return
}

// lookup returns the session CSRF token for a valid cookie.
func (s *sessionStore) lookup(cookie string, now time.Time) (csrf string, ok bool) {
	if cookie == "" {
		return "", false
	}
	key := sha256.Sum256([]byte(cookie))
	s.mu.Lock()
	defer s.mu.Unlock()
	v := s.sessions[key]
	if v == nil {
		return "", false
	}
	if now.After(v.expires) || now.Sub(v.last) > s.idle {
		delete(s.sessions, key)
		return "", false
	}
	v.last = now
	return v.csrf, true
}

// valid reports whether a cookie is still a live session, without refreshing
// its idle timer (used by long-lived streams).
func (s *sessionStore) valid(cookie string, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := sha256.Sum256([]byte(cookie))
	v := s.sessions[key]
	if v == nil {
		return false
	}
	if now.After(v.expires) || now.Sub(v.last) > s.idle {
		delete(s.sessions, key)
		return false
	}
	return true
}

func (s *sessionStore) destroy(cookie string) {
	s.mu.Lock()
	delete(s.sessions, sha256.Sum256([]byte(cookie)))
	s.mu.Unlock()
}

func constEq(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// failLimiter implements per-IP brute-force lockout.
type failLimiter struct {
	mu       sync.Mutex
	max      int
	window   time.Duration
	lockout  time.Duration
	failures map[string]*failState
}

type failState struct {
	count  int
	first  time.Time
	locked time.Time // lockout end
}

// blocked reports whether ip is locked out and for how much longer.
func (l *failLimiter) blocked(ip string, now time.Time) (time.Duration, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if f := l.failures[ip]; f != nil && now.Before(f.locked) {
		return f.locked.Sub(now), true
	}
	return 0, false
}

func (l *failLimiter) fail(ip string, now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.failures) > 4096 {
		for k, v := range l.failures {
			if now.After(v.locked) && now.Sub(v.first) > l.window {
				delete(l.failures, k)
			}
		}
	}
	f := l.failures[ip]
	if f == nil || (now.After(f.locked) && now.Sub(f.first) > l.window) {
		f = &failState{first: now}
		l.failures[ip] = f
	}
	f.count++
	if f.count >= l.max {
		f.locked = now.Add(l.lockout)
		f.count = 0
		f.first = now
	}
}

func (l *failLimiter) success(ip string) {
	l.mu.Lock()
	delete(l.failures, ip)
	l.mu.Unlock()
}
