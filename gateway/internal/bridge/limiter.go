package bridge

import (
	"net/netip"
	"sync"
	"time"
)

// bucket is a token bucket shared by all connections of one client IP.
type bucket struct {
	mu     sync.Mutex
	rate   float64
	burst  float64
	tokens float64
	last   time.Time
	now    func() time.Time
}

func (b *bucket) allow() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	t := b.now()
	if dt := t.Sub(b.last).Seconds(); dt > 0 {
		b.tokens += dt * b.rate
		if b.tokens > b.burst {
			b.tokens = b.burst
		}
		b.last = t
	}
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

type ipState struct {
	conns int
	b     *bucket
	idle  time.Time // when conns last reached zero
}

// ipLimiter tracks per-IP connection counts and packet budgets.
type ipLimiter struct {
	cfg       Config
	mu        sync.Mutex
	ips       map[netip.Addr]*ipState
	lastSweep time.Time
}

func newIPLimiter(cfg Config) *ipLimiter {
	return &ipLimiter{cfg: cfg, ips: map[netip.Addr]*ipState{}}
}

// acquire registers a connection from ip, or reports false if the IP is at its
// connection limit.  Packet budgets outlive connections for a minute so that
// reconnecting does not refill them.
func (l *ipLimiter) acquire(ip netip.Addr) (*bucket, func(), bool) {
	now := l.cfg.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	if now.Sub(l.lastSweep) > 30*time.Second {
		l.lastSweep = now
		for k, st := range l.ips {
			if st.conns == 0 && now.Sub(st.idle) > time.Minute {
				delete(l.ips, k)
			}
		}
	}
	st := l.ips[ip]
	if st == nil {
		st = &ipState{b: &bucket{rate: l.cfg.PacketsPerSecond, burst: float64(l.cfg.PacketBurst), tokens: float64(l.cfg.PacketBurst), last: now, now: l.cfg.Now}}
		l.ips[ip] = st
	}
	if st.conns >= l.cfg.MaxConnsPerIP {
		return nil, nil, false
	}
	st.conns++
	var once sync.Once
	return st.b, func() {
		once.Do(func() {
			l.mu.Lock()
			defer l.mu.Unlock()
			if st.conns--; st.conns == 0 {
				st.idle = l.cfg.Now()
			}
		})
	}, true
}
