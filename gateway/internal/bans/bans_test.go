package bans

import (
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func fixedNow(t *testing.T) func() time.Time {
	t.Helper()
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	return func() time.Time { return now }
}

func TestAddMatchRangeAndPersist(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "bans.json")
	tbl, err := New(Options{Path: path, Now: fixedNow(t)})
	if err != nil {
		t.Fatal(err)
	}
	e, err := tbl.Add(Entry{Range: "203.0.113.0/24", Reason: "griefing\nspam"})
	if err != nil {
		t.Fatal(err)
	}
	if e.ID == "" || e.Reason != "griefingspam" {
		t.Fatalf("entry: %+v", e)
	}
	if _, ok := tbl.Match(netip.MustParseAddr("203.0.113.9"), "", true); !ok {
		t.Fatal("range ban did not match")
	}
	if _, ok := tbl.Match(netip.MustParseAddr("203.0.114.9"), "", true); ok {
		t.Fatal("unrelated address matched")
	}
	// Reload from disk.
	again, err := New(Options{Path: path, Now: fixedNow(t)})
	if err != nil {
		t.Fatal(err)
	}
	if len(again.List()) != 1 {
		t.Fatalf("reloaded %d entries", len(again.List()))
	}
	if _, ok := again.Match(netip.MustParseAddr("203.0.113.200"), "", true); !ok {
		t.Fatal("persisted ban did not match")
	}
}

func TestExactAddressAndSession(t *testing.T) {
	tbl, err := New(Options{Now: fixedNow(t)})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tbl.Add(Entry{Range: "198.51.100.7"}); err != nil {
		t.Fatal(err)
	}
	if _, err := tbl.Add(Entry{Session: "0123456789abcdef0123456789abcdef"}); err != nil {
		t.Fatal(err)
	}
	if _, ok := tbl.Match(netip.MustParseAddr("198.51.100.7"), "", true); !ok {
		t.Fatal("exact address did not match")
	}
	if _, ok := tbl.Match(netip.MustParseAddr("198.51.100.8"), "", true); ok {
		t.Fatal("neighbour matched an exact address")
	}
	if _, ok := tbl.Match(netip.Addr{}, "0123456789abcdef0123456789abcdef", true); !ok {
		t.Fatal("session did not match")
	}
	if _, ok := tbl.Match(netip.Addr{}, "ffffffffffffffffffffffffffffffff", true); ok {
		t.Fatal("unrelated session matched")
	}
}

func TestIPv6AndPublicOnly(t *testing.T) {
	tbl, err := New(Options{Now: fixedNow(t)})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tbl.Add(Entry{Range: "2001:db8::/32", PublicOnly: true}); err != nil {
		t.Fatal(err)
	}
	addr := netip.MustParseAddr("2001:db8::5")
	if _, ok := tbl.Match(addr, "", false); ok {
		t.Fatal("public-only entry blocked a private room")
	}
	if _, ok := tbl.Match(addr, "", true); !ok {
		t.Fatal("public-only entry did not block a public server")
	}
}

func TestExpiryAndRemove(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	tbl, err := New(Options{Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	exp := now.Add(time.Hour)
	e, err := tbl.Add(Entry{Range: "192.0.2.1", Expires: &exp})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := tbl.Match(netip.MustParseAddr("192.0.2.1"), "", true); !ok {
		t.Fatal("live entry did not match")
	}
	now = now.Add(2 * time.Hour)
	if _, ok := tbl.Match(netip.MustParseAddr("192.0.2.1"), "", true); ok {
		t.Fatal("expired entry matched")
	}
	if !tbl.Remove(e.ID) {
		t.Fatal("remove reported absent")
	}
	if tbl.Remove(e.ID) {
		t.Fatal("second remove reported present")
	}
}

func TestRejectsBadEntries(t *testing.T) {
	tbl, err := New(Options{Now: fixedNow(t)})
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range []Entry{
		{},
		{Range: "not an address"},
		{Range: "192.0.2.0/33"},
		{Session: "short"},
		{Session: "has space"},
	} {
		if _, err := tbl.Add(e); err == nil {
			t.Fatalf("accepted %+v", e)
		}
	}
}

func TestBlocklist(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "blocklist.txt")
	if err := os.WriteFile(path, []byte("# datacenter ranges\n10.0.0.0/8 hosting\nbad line\n2001:db8::/32 vpn\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	tbl, err := New(Options{BlocklistPath: path, Now: fixedNow(t)})
	if err != nil {
		t.Fatal(err)
	}
	if tbl.BlocklistLen() != 2 {
		t.Fatalf("blocklist entries: %d", tbl.BlocklistLen())
	}
	if e, ok := tbl.Match(netip.MustParseAddr("10.1.2.3"), "", true); !ok || e.Reason != "hosting" {
		t.Fatalf("blocklist match: %+v %v", e, ok)
	}
	if _, ok := tbl.Match(netip.MustParseAddr("10.1.2.3"), "", false); ok {
		t.Fatal("blocklist applied to a private room")
	}
}

func TestSignedCookieIsNormalizedToSessionID(t *testing.T) {
	c := NewSessionCodec("secret")
	id, _ := c.NewSession()
	tbl, err := New(Options{Now: fixedNow(t)})
	if err != nil {
		t.Fatal(err)
	}
	e, err := tbl.Add(Entry{Session: c.Sign(id)})
	if err != nil {
		t.Fatal(err)
	}
	if e.Session != id {
		t.Fatalf("stored session %q want %q", e.Session, id)
	}
	if _, ok := tbl.Match(netip.Addr{}, id, true); !ok {
		t.Fatal("ban did not match the raw session ID")
	}
}

func TestSessionCodec(t *testing.T) {
	c := NewSessionCodec("test-secret")
	id, err := c.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	v := c.Sign(id)
	if got, ok := c.Verify(v); !ok || got != id {
		t.Fatalf("verify: %q %v", got, ok)
	}
	if _, ok := c.Verify(id + ".deadbeef"); ok {
		t.Fatal("tampered signature verified")
	}
	if _, ok := c.Verify("garbage"); ok {
		t.Fatal("garbage verified")
	}
	other := NewSessionCodec("other-secret")
	if _, ok := other.Verify(v); ok {
		t.Fatal("checked with a different key")
	}

	req := httptest.NewRequest("GET", "/api/servers", nil)
	rec := httptest.NewRecorder()
	sid := c.Ensure(rec, req, false)
	if sid == "" {
		t.Fatal("no session issued")
	}
	cookie := rec.Result().Cookies()
	if len(cookie) != 1 || cookie[0].Name != CookieName {
		t.Fatalf("cookie: %+v", cookie)
	}
	// Ensure again with the cookie returns the same ID and sets no cookie.
	req2 := httptest.NewRequest("GET", "/api/servers", nil)
	req2.AddCookie(cookie[0])
	rec2 := httptest.NewRecorder()
	if got := c.Ensure(rec2, req2, false); got != sid {
		t.Fatalf("reused session: %q want %q", got, sid)
	}
	if len(rec2.Result().Cookies()) != 0 {
		t.Fatal("second Ensure set another cookie")
	}
	// A middleware-issued session in the context is reused without a cookie.
	req3 := httptest.NewRequest("GET", "/api/servers", nil)
	req3 = req3.WithContext(WithSession(req3.Context(), "abcdefabcdefabcdefabcdefabcdefab"))
	rec3 := httptest.NewRecorder()
	if got := c.Ensure(rec3, req3, false); got != "abcdefabcdefabcdefabcdefabcdefab" {
		t.Fatalf("context session: %q", got)
	}
	if len(rec3.Result().Cookies()) != 0 {
		t.Fatal("context session set a cookie")
	}
}
