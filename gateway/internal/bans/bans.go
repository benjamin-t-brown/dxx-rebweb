// Package bans is the gateway-wide moderation table.  A single entry blocks an
// exact address, an IPv4/IPv6 CIDR range, or a signed browser session ID on
// every game socket, staging lobby, join authentication and room creation
// request, so one ban added through the Web Admin follows a griefer across
// every server the gateway fronts.
//
// Entries persist in a small JSON document.  The optional datacenter/VPN
// blocklist is read from a CIDR-per-line file and only applies to public
// servers; private/invite rooms stay reachable through their unlisted link.
package bans

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// CookieName is the browser session cookie the gateway signs and issues.  A
// ban entry may name its value to block that browser even after an address
// change.
const CookieName = "dxx_sid"

// SessionCookieTTL keeps a browser session stable for a year, matching the
// lifetime players expect from a server browser.
const SessionCookieTTL = 365 * 24 * time.Hour

const (
	maxReasonLen  = 200
	minSessionLen = 8
	maxSessionLen = 128
)

var (
	// ErrNoTarget rejects an entry that names neither an address nor a session.
	ErrNoTarget = errors.New("bans: an entry needs a range or a session")
	// ErrBadRange rejects a malformed address or CIDR prefix.
	ErrBadRange = errors.New("bans: range must be an IP address or a CIDR prefix")
	// ErrBadSession rejects a session value with control characters or an
	// implausible length.
	ErrBadSession = errors.New("bans: session must be 8 to 128 printable characters")
)

// Entry is one ban.  Range is an exact address ("203.0.113.9") or a CIDR
// prefix ("203.0.113.0/24", "2001:db8::/32").  Session is the signed browser
// session ID or, for a signed-in player, the verified Discord account ID.
// Either or both may be set.  Expires is nil for a permanent ban.  PublicOnly
// marks blocklist-derived entries that only apply to public servers.
type Entry struct {
	ID         string     `json:"id"`
	Range      string     `json:"range,omitempty"`
	Session    string     `json:"session,omitempty"`
	Reason     string     `json:"reason,omitempty"`
	PublicOnly bool       `json:"public_only,omitempty"`
	Created    time.Time  `json:"created"`
	Expires    *time.Time `json:"expires,omitempty"`
}

// Active reports whether the entry still applies at now.
func (e Entry) Active(now time.Time) bool {
	return e.Expires == nil || e.Expires.After(now)
}

// permanent reports whether the entry never expires.
func (e Entry) permanent() bool { return e.Expires == nil }

type record struct {
	entry  Entry
	prefix netip.Prefix
}

type blocked struct {
	prefix netip.Prefix
	reason string
}

// Options configures a Table.  Path empty keeps the table in memory only.
type Options struct {
	Path          string
	BlocklistPath string
	Now           func() time.Time
}

// Table is the concurrent ban state.
type Table struct {
	mu        sync.RWMutex
	path      string
	now       func() time.Time
	entries   map[string]record
	blocklist []blocked
	listeners []func(Entry)
}

type fileFormat struct {
	Version int     `json:"version"`
	Bans    []Entry `json:"bans"`
}

// New loads the persistent table and the optional blocklist.  A missing file
// is an empty table; a corrupt file is an error so an administrator notices
// instead of silently losing bans.
func New(o Options) (*Table, error) {
	if o.Now == nil {
		o.Now = time.Now
	}
	t := &Table{path: o.Path, now: o.Now, entries: map[string]record{}}
	if o.Path != "" {
		if err := t.load(); err != nil {
			return nil, err
		}
	}
	if o.BlocklistPath != "" {
		if err := t.loadBlocklist(o.BlocklistPath); err != nil {
			return nil, err
		}
	}
	return t, nil
}

func (t *Table) load() error {
	b, err := os.ReadFile(t.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("bans: read %s: %w", t.path, err)
	}
	var doc fileFormat
	if err := json.Unmarshal(b, &doc); err != nil {
		return fmt.Errorf("bans: parse %s: %w", t.path, err)
	}
	now := t.now()
	for _, e := range doc.Bans {
		rec, err := parseEntry(e)
		if err != nil || !e.Active(now) {
			continue
		}
		t.entries[e.ID] = rec
	}
	return nil
}

func (t *Table) loadBlocklist(path string) error {
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("bans: read blocklist %s: %w", path, err)
	}
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		prefix, err := parsePrefix(fields[0])
		if err != nil {
			continue // one bad line must not disable the whole blocklist
		}
		reason := "datacenter/VPN blocklist"
		if len(fields) > 1 {
			reason = sanitize(strings.Join(fields[1:], " "), maxReasonLen)
		}
		t.blocklist = append(t.blocklist, blocked{prefix: prefix, reason: reason})
	}
	return nil
}

func parsePrefix(text string) (netip.Prefix, error) {
	if strings.Contains(text, "/") {
		p, err := netip.ParsePrefix(text)
		if err != nil {
			return netip.Prefix{}, ErrBadRange
		}
		return p.Masked(), nil
	}
	a, err := netip.ParseAddr(text)
	if err != nil {
		return netip.Prefix{}, ErrBadRange
	}
	a = a.Unmap()
	return netip.PrefixFrom(a, a.BitLen()), nil
}

func parseEntry(e Entry) (record, error) {
	if e.Range == "" && e.Session == "" {
		return record{}, ErrNoTarget
	}
	rec := record{entry: e}
	if e.Range != "" {
		p, err := parsePrefix(e.Range)
		if err != nil {
			return record{}, err
		}
		rec.prefix = p
	}
	if e.Session != "" && !validSession(e.Session) {
		return record{}, ErrBadSession
	}
	// Administrators may paste the signed cookie value or just the session
	// ID; store the ID so either form matches.
	if i := strings.IndexByte(e.Session, '.'); i == 32 && isHex(e.Session[:i]) {
		e.Session = e.Session[:i]
		rec.entry.Session = e.Session
	}
	return rec, nil
}

func validSession(s string) bool {
	if len(s) < minSessionLen || len(s) > maxSessionLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x21 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

// sanitize strips control characters and caps the length.
func sanitize(s string, max int) string {
	var b strings.Builder
	for i := 0; i < len(s) && b.Len() < max; i++ {
		c := s[i]
		if c >= 0x20 && c <= 0x7e {
			b.WriteByte(c)
		}
	}
	return strings.TrimSpace(b.String())
}

// OnAdd registers a callback for every entry added after this call.  The
// callback runs without the table lock, so it may call back into the table.
func (t *Table) OnAdd(fn func(Entry)) {
	if fn == nil {
		return
	}
	t.mu.Lock()
	t.listeners = append(t.listeners, fn)
	t.mu.Unlock()
}

// Add validates e, stores it, persists the table and notifies listeners.  The
// returned entry has its generated ID and timestamps filled in.
func (t *Table) Add(e Entry) (Entry, error) {
	rec, err := parseEntry(e)
	if err != nil {
		return Entry{}, err
	}
	e = rec.entry
	now := t.now()
	e.Created = now
	e.Reason = sanitize(e.Reason, maxReasonLen)
	if e.Expires != nil && !e.Expires.After(now) {
		return Entry{}, errors.New("bans: expiry is in the past")
	}
	t.mu.Lock()
	for {
		if e.ID != "" {
			if _, dup := t.entries[e.ID]; !dup {
				break
			}
		}
		id, err := randomHex(8)
		if err != nil {
			t.mu.Unlock()
			return Entry{}, err
		}
		e.ID = "ban-" + id
	}
	rec.entry = e
	t.entries[e.ID] = rec
	listeners := append([]func(Entry){}, t.listeners...)
	saveErr := t.saveLocked()
	t.mu.Unlock()
	for _, fn := range listeners {
		fn(e)
	}
	if saveErr != nil {
		return e, saveErr
	}
	return e, nil
}

// Remove deletes the entry with id and reports whether it existed.
func (t *Table) Remove(id string) bool {
	t.mu.Lock()
	_, ok := t.entries[id]
	if ok {
		delete(t.entries, id)
		_ = t.saveLocked()
	}
	t.mu.Unlock()
	return ok
}

// List returns the active entries, oldest first.
func (t *Table) List() []Entry {
	now := t.now()
	t.mu.RLock()
	out := make([]Entry, 0, len(t.entries))
	for _, rec := range t.entries {
		if rec.entry.Active(now) {
			out = append(out, rec.entry)
		}
	}
	t.mu.RUnlock()
	sort.Slice(out, func(i, j int) bool {
		if out[i].Created.Equal(out[j].Created) {
			return out[i].ID < out[j].ID
		}
		return out[i].Created.Before(out[j].Created)
	})
	return out
}

// Purge drops expired entries, persisting when anything changed.
func (t *Table) Purge() {
	now := t.now()
	t.mu.Lock()
	changed := false
	for id, rec := range t.entries {
		if !rec.entry.Active(now) {
			delete(t.entries, id)
			changed = true
		}
	}
	if changed {
		_ = t.saveLocked()
	}
	t.mu.Unlock()
}

// Match reports the first active ban matching addr or session.  public selects
// whether public-only blocklist entries apply.
func (t *Table) Match(addr netip.Addr, session string, public bool) (Entry, bool) {
	return t.MatchAny(addr, []string{session}, public)
}

// MatchAny matches any of the client's identifiers: the signed browser
// session and, when signed in, the verified account ID.
func (t *Table) MatchAny(addr netip.Addr, sessions []string, public bool) (Entry, bool) {
	now := t.now()
	addr = addr.Unmap()
	t.mu.RLock()
	defer t.mu.RUnlock()
	for _, rec := range t.entries {
		for _, session := range sessions {
			if MatchesEntry(rec.entry, rec.prefix, addr, session, public, now) {
				return rec.entry, true
			}
		}
	}
	if public && addr.IsValid() {
		for _, b := range t.blocklist {
			if b.prefix.Contains(addr) {
				return Entry{ID: "blocklist", Range: b.prefix.String(), Reason: b.reason, PublicOnly: true}, true
			}
		}
	}
	return Entry{}, false
}

// MatchesEntry reports whether one entry blocks the given client.  It is used
// to drop live sessions when a ban is added.  now is supplied so a caller can
// reuse a single timestamp.
func MatchesEntry(e Entry, prefix netip.Prefix, addr netip.Addr, session string, public bool, now time.Time) bool {
	if !e.Active(now) || (e.PublicOnly && !public) {
		return false
	}
	if e.Session != "" && session != "" && e.Session == session {
		return true
	}
	if e.Range == "" || !addr.IsValid() {
		return false
	}
	if !prefix.IsValid() {
		p, err := parsePrefix(e.Range)
		if err != nil {
			return false
		}
		prefix = p
	}
	return prefix.Contains(addr.Unmap())
}

// Matches reports whether entry e matches the client.
func (t *Table) Matches(e Entry, addr netip.Addr, session string, public bool) bool {
	return MatchesEntry(e, netip.Prefix{}, addr.Unmap(), session, public, t.now())
}

// BlocklistLen reports how many datacenter/VPN prefixes are loaded.
func (t *Table) BlocklistLen() int {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return len(t.blocklist)
}

func (t *Table) saveLocked() error {
	if t.path == "" {
		return nil
	}
	now := t.now()
	doc := fileFormat{Version: 1, Bans: make([]Entry, 0, len(t.entries))}
	for _, rec := range t.entries {
		if rec.entry.Active(now) {
			doc.Bans = append(doc.Bans, rec.entry)
		}
	}
	sort.Slice(doc.Bans, func(i, j int) bool { return doc.Bans[i].ID < doc.Bans[j].ID })
	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	b = append(b, '\n')
	if err := os.MkdirAll(filepath.Dir(t.path), 0o700); err != nil {
		return fmt.Errorf("bans: work dir: %w", err)
	}
	tmp := t.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return fmt.Errorf("bans: write %s: %w", tmp, err)
	}
	if err := os.Rename(tmp, t.path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("bans: replace %s: %w", t.path, err)
	}
	return nil
}

func randomHex(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// SessionCodec signs the browser session cookie.  The signature keeps players
// from choosing another client's session ID to dodge or inherit a ban.
type SessionCodec struct {
	key []byte
}

// NewSessionCodec derives the signing key from secret.  An empty secret makes
// a random per-process key: sessions survive until the gateway restarts.
func NewSessionCodec(secret string) *SessionCodec {
	if secret == "" {
		raw := make([]byte, 32)
		if _, err := rand.Read(raw); err != nil {
			panic(err)
		}
		return &SessionCodec{key: raw}
	}
	sum := sha256.Sum256([]byte(secret))
	return &SessionCodec{key: sum[:]}
}

func (c *SessionCodec) mac(id string) []byte {
	m := hmac.New(sha256.New, c.key)
	m.Write([]byte(id))
	return m.Sum(nil)
}

// NewSession returns a fresh random session ID.
func (c *SessionCodec) NewSession() (string, error) { return randomHex(16) }

// Sign encodes id with its HMAC.
func (c *SessionCodec) Sign(id string) string {
	return id + "." + hex.EncodeToString(c.mac(id))
}

// Verify returns the session ID from a signed value.
func (c *SessionCodec) Verify(value string) (string, bool) {
	id, sig, ok := strings.Cut(value, ".")
	if !ok || len(id) != 32 || !isHex(id) {
		return "", false
	}
	got, err := hex.DecodeString(sig)
	if err != nil {
		return "", false
	}
	if subtle.ConstantTimeCompare(got, c.mac(id)) != 1 {
		return "", false
	}
	return id, true
}

func isHex(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

type sessionContextKey struct{}

// WithSession records the session ID a middleware issued, so downstream
// handlers agree with the cookie that was sent instead of issuing another.
func WithSession(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, sessionContextKey{}, id)
}

func sessionFromContext(ctx context.Context) (string, bool) {
	id, ok := ctx.Value(sessionContextKey{}).(string)
	return id, ok && id != ""
}

// Current returns the verified session ID on the request, if any.
func (c *SessionCodec) Current(r *http.Request) (string, bool) {
	if id, ok := sessionFromContext(r.Context()); ok {
		return id, true
	}
	ck, err := r.Cookie(CookieName)
	if err != nil {
		return "", false
	}
	return c.Verify(ck.Value)
}

// Ensure returns the request's verified session ID, issuing and setting a
// signed cookie when the request has none.
func (c *SessionCodec) Ensure(w http.ResponseWriter, r *http.Request, secure bool) string {
	if id, ok := c.Current(r); ok {
		return id
	}
	id, err := c.NewSession()
	if err != nil {
		return ""
	}
	http.SetCookie(w, &http.Cookie{
		Name: CookieName, Value: c.Sign(id), Path: "/", HttpOnly: true,
		Secure: secure, SameSite: http.SameSiteLaxMode, MaxAge: int(SessionCookieTTL.Seconds()),
	})
	return id
}

// Session returns the session ID without issuing one.  Handlers that already
// ran Ensure use this to avoid touching the response again.
func (c *SessionCodec) Session(r *http.Request) string {
	id, _ := c.Current(r)
	return id
}
