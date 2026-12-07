package joinauth

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

// clock is a settable time source for the store and its limiter.
type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func newStore(t *testing.T) (*Store, *clock) {
	t.Helper()
	c := &clock{now: time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)}
	return New(Options{Now: c.Now}), c
}

func TestLoginMintsSingleUseServerScopedToken(t *testing.T) {
	s, _ := newStore(t)
	if err := s.SetPassword("d2-1", "hunter2"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Login("203.0.113.1", "d2-1", "wrong"); !errors.Is(err, ErrBadPassword) {
		t.Fatalf("wrong password: %v", err)
	}
	tok, err := s.Login("203.0.113.1", "d2-1", "hunter2")
	if err != nil || len(tok) < 32 {
		t.Fatalf("login: %q %v", tok, err)
	}
	// A token presented to another server is refused and spent.
	if s.Consume("d2-2", tok) {
		t.Fatal("token accepted for a different server")
	}
	if s.Consume("d2-1", tok) {
		t.Fatal("token still usable after a misdirected attempt")
	}
	tok, err = s.Login("203.0.113.1", "d2-1", "hunter2")
	if err != nil {
		t.Fatal(err)
	}
	if !s.Consume("d2-1", tok) {
		t.Fatal("fresh token rejected")
	}
	if s.Consume("d2-1", tok) {
		t.Fatal("replayed token accepted")
	}
}

func TestTokensExpire(t *testing.T) {
	s, c := newStore(t)
	_ = s.SetPassword("d1-1", "pw")
	tok, err := s.Login("203.0.113.2", "d1-1", "pw")
	if err != nil {
		t.Fatal(err)
	}
	c.Advance(31 * time.Second)
	if s.Consume("d1-1", tok) {
		t.Fatal("expired token accepted")
	}
}

func TestEmptyAndUnknownTokensRejected(t *testing.T) {
	s, _ := newStore(t)
	_ = s.SetPassword("d1-1", "pw")
	if s.Consume("d1-1", "") || s.Consume("d1-1", "not-a-token") {
		t.Fatal("bogus token accepted")
	}
}

func TestLoginRateLimitPerIP(t *testing.T) {
	c := &clock{now: time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)}
	s := New(Options{Now: c.Now})
	_ = s.SetPassword("d1-1", "pw")
	for i := 0; i < 10; i++ {
		if _, err := s.Login("198.51.100.7", "d1-1", "nope"); !errors.Is(err, ErrBadPassword) {
			t.Fatalf("attempt %d: %v", i, err)
		}
	}
	if _, err := s.Login("198.51.100.7", "d1-1", "pw"); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("correct password must still be limited: %v", err)
	}
	if _, err := s.Login("198.51.100.8", "d1-1", "pw"); err != nil {
		t.Fatalf("another address must not be limited: %v", err)
	}
	c.Advance(time.Minute + time.Second)
	if _, err := s.Login("198.51.100.7", "d1-1", "pw"); err != nil {
		t.Fatalf("budget must recover after the window: %v", err)
	}
}

func TestOpenServerNeedsNoToken(t *testing.T) {
	s, _ := newStore(t)
	if s.Required("d1-1") {
		t.Fatal("unprotected server reports a password")
	}
	if _, err := s.Login("203.0.113.3", "d1-1", "anything"); !errors.Is(err, ErrNotProtected) {
		t.Fatalf("login on open server: %v", err)
	}
	if _, err := s.Issue("d1-1"); !errors.Is(err, ErrNotProtected) {
		t.Fatalf("issue on open server: %v", err)
	}
}

func TestClearAndForgetDropTokens(t *testing.T) {
	s, _ := newStore(t)
	_ = s.SetPassword("d1-1", "pw")
	tok, _ := s.Issue("d1-1")
	if err := s.SetPassword("d1-1", ""); err != nil {
		t.Fatal(err)
	}
	if s.Required("d1-1") || s.Consume("d1-1", tok) {
		t.Fatal("clearing must drop the password and its tokens")
	}
	_ = s.SetPassword("d1-2", "pw")
	tok, _ = s.Issue("d1-2")
	s.Forget("d1-2")
	if s.Required("d1-2") || s.Consume("d1-2", tok) {
		t.Fatal("forget must drop the password and its tokens")
	}
}

func TestPasswordLengthLimit(t *testing.T) {
	s, _ := newStore(t)
	if err := s.SetPassword("d1-1", strings.Repeat("x", MaxPasswordLen+1)); !errors.Is(err, ErrPasswordTooLong) {
		t.Fatalf("over-long password: %v", err)
	}
	if err := s.SetPassword("d1-1", strings.Repeat("x", MaxPasswordLen)); err != nil {
		t.Fatalf("maximum length password: %v", err)
	}
}

// Many goroutines racing on one token: exactly one may spend it.
func TestConcurrentConsumeSpendsOnce(t *testing.T) {
	s, _ := newStore(t)
	_ = s.SetPassword("d2-1", "pw")
	tok, err := s.Issue("d2-1")
	if err != nil {
		t.Fatal(err)
	}
	var wins int
	var mu sync.Mutex
	var wg sync.WaitGroup
	for i := 0; i < 64; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if s.Consume("d2-1", tok) {
				mu.Lock()
				wins++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if wins != 1 {
		t.Fatalf("token spent %d times", wins)
	}
}

func TestLimiterSlidingWindow(t *testing.T) {
	c := &clock{now: time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)}
	l := NewLimiter(2, time.Minute, c.Now)
	if !l.Allow("a") || !l.Allow("a") || l.Allow("a") {
		t.Fatal("limit of 2 not enforced")
	}
	c.Advance(30 * time.Second)
	if l.Allow("a") {
		t.Fatal("window slid too early")
	}
	c.Advance(31 * time.Second)
	if !l.Allow("a") {
		t.Fatal("old hits must age out")
	}
}
