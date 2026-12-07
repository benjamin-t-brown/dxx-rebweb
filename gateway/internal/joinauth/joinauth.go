// Package joinauth holds per-server join passwords, the single-use join tokens
// a correct password (or room creation) mints, and the per-key attempt limiter
// that guards password checks and room creation.
//
// Passwords are kept only as SHA-256 digests and compared in constant time.
// Tokens are random, stored by digest, bound to one server id, and consumed on
// first use.  Nothing here ever returns a password.
package joinauth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"sync"
	"time"
)

// MaxPasswordLen is the longest join password accepted.
const MaxPasswordLen = 64

var (
	// ErrRateLimited means the key (client IP) used up its attempt budget.
	ErrRateLimited = errors.New("joinauth: too many attempts")
	// ErrNotProtected means the server has no join password, so none is needed.
	ErrNotProtected = errors.New("joinauth: server has no join password")
	// ErrBadPassword means the password did not match.
	ErrBadPassword = errors.New("joinauth: wrong password")
	// ErrPasswordTooLong means the password exceeds MaxPasswordLen bytes.
	ErrPasswordTooLong = errors.New("joinauth: password too long")
)

const (
	defaultTokenTTL  = 30 * time.Second
	defaultLoginMax  = 10
	defaultWindow    = time.Minute
	maxLiveTokens    = 4096
	limiterPruneSize = 4096
)

// Options configures a Store.  Zero values pick the documented defaults.
type Options struct {
	TokenTTL    time.Duration // default 30s
	LoginLimit  int           // password attempts per IP per window (default 10)
	LoginWindow time.Duration // default 1 minute
	Now         func() time.Time
}

// Store is the join authentication state shared by the registry, the bridge,
// room creation and the Web Admin.  It is safe for concurrent use.
type Store struct {
	now func() time.Time
	ttl time.Duration

	login *Limiter

	mu      sync.Mutex
	secrets map[string][sha256.Size]byte
	tokens  map[[sha256.Size]byte]token
}

type token struct {
	server  string
	expires time.Time
}

// New builds a store.
func New(o Options) *Store {
	if o.TokenTTL <= 0 {
		o.TokenTTL = defaultTokenTTL
	}
	if o.LoginLimit <= 0 {
		o.LoginLimit = defaultLoginMax
	}
	if o.LoginWindow <= 0 {
		o.LoginWindow = defaultWindow
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	return &Store{
		now:     o.Now,
		ttl:     o.TokenTTL,
		login:   NewLimiter(o.LoginLimit, o.LoginWindow, o.Now),
		secrets: map[string][sha256.Size]byte{},
		tokens:  map[[sha256.Size]byte]token{},
	}
}

// SetPassword sets the join password for a server.  An empty password clears
// it.  Setting a password does not invalidate tokens already minted.
func (s *Store) SetPassword(id, password string) error {
	if len(password) > MaxPasswordLen {
		return ErrPasswordTooLong
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if password == "" {
		delete(s.secrets, id)
		s.dropTokensLocked(id)
		return nil
	}
	s.secrets[id] = sha256.Sum256([]byte(password))
	return nil
}

// Forget removes a server's password and every token issued for it.  Call it
// when a server leaves the registry.
func (s *Store) Forget(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.secrets, id)
	s.dropTokensLocked(id)
}

// Required reports whether a server currently needs a join token.
func (s *Store) Required(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.secrets[id]
	return ok
}

// Login checks password against the server's join password for a client at
// ip.  Every attempt counts against the IP's budget, success or failure.  On
// success it mints a single-use token scoped to the server.
func (s *Store) Login(ip, id, password string) (string, error) {
	if !s.login.Allow(ip) {
		return "", ErrRateLimited
	}
	s.mu.Lock()
	want, ok := s.secrets[id]
	s.mu.Unlock()
	if !ok {
		return "", ErrNotProtected
	}
	got := sha256.Sum256([]byte(password))
	if subtle.ConstantTimeCompare(got[:], want[:]) != 1 {
		return "", ErrBadPassword
	}
	return s.Issue(id)
}

// Issue mints a single-use token for a server that requires one.  Room
// creation uses it so the creator joins without re-entering the password.
func (s *Store) Issue(id string) (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	tok := base64.RawURLEncoding.EncodeToString(raw)
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.secrets[id]; !ok {
		return "", ErrNotProtected
	}
	now := s.now()
	if len(s.tokens) >= maxLiveTokens {
		for k, t := range s.tokens {
			if now.After(t.expires) {
				delete(s.tokens, k)
			}
		}
	}
	if len(s.tokens) >= maxLiveTokens {
		return "", errors.New("joinauth: too many outstanding tokens")
	}
	s.tokens[sha256.Sum256([]byte(tok))] = token{server: id, expires: now.Add(s.ttl)}
	return tok, nil
}

// Consume checks a token for server id and spends it.  It returns true only
// for a live, unspent token minted for that server.  A token is spent by any
// attempt that finds it, so a replayed or misdirected token never works twice.
func (s *Store) Consume(id, tok string) bool {
	if tok == "" {
		return false
	}
	key := sha256.Sum256([]byte(tok))
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tokens[key]
	if !ok {
		return false
	}
	delete(s.tokens, key)
	return t.server == id && !s.now().After(t.expires)
}

func (s *Store) dropTokensLocked(id string) {
	for k, t := range s.tokens {
		if t.server == id {
			delete(s.tokens, k)
		}
	}
}

// Limiter allows at most max events per key within a sliding window.
type Limiter struct {
	mu     sync.Mutex
	max    int
	window time.Duration
	now    func() time.Time
	hits   map[string][]time.Time
}

// NewLimiter builds a limiter.  now may be nil (time.Now).
func NewLimiter(max int, window time.Duration, now func() time.Time) *Limiter {
	if now == nil {
		now = time.Now
	}
	return &Limiter{max: max, window: window, now: now, hits: map[string][]time.Time{}}
}

// Allow records an event for key and reports whether it is within budget.
func (l *Limiter) Allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	cut := now.Add(-l.window)
	if len(l.hits) > limiterPruneSize {
		for k, ts := range l.hits {
			if len(ts) == 0 || ts[len(ts)-1].Before(cut) {
				delete(l.hits, k)
			}
		}
	}
	ts := l.hits[key]
	i := 0
	for i < len(ts) && ts[i].Before(cut) {
		i++
	}
	ts = ts[i:]
	if len(ts) >= l.max {
		l.hits[key] = ts
		return false
	}
	l.hits[key] = append(ts, now)
	return true
}
