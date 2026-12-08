package admin

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/dxx-rebirth/dxx-gateway/internal/bans"
)

func TestBanEndpoints(t *testing.T) {
	tbl, err := bans.New(bans.Options{})
	if err != nil {
		t.Fatal(err)
	}
	var kicked int
	tbl.OnAdd(func(bans.Entry) { kicked++ })
	f := newFixture(t, func(c *Config) { c.Bans = tbl; c.Now = time.Now })

	// Add a CIDR ban with an expiry.
	w := f.do(req{method: "POST", path: "/admin/api/bans", bearer: testToken,
		body: `{"range":"203.0.113.0/24","reason":"griefing","duration_sec":3600}`})
	if w.Code != http.StatusCreated {
		t.Fatalf("add: %d %s", w.Code, w.Body)
	}
	var added struct {
		Ban bans.Entry `json:"ban"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &added); err != nil {
		t.Fatal(err)
	}
	if added.Ban.ID == "" || added.Ban.Range != "203.0.113.0/24" || added.Ban.Expires == nil || added.Ban.Reason != "griefing" {
		t.Fatalf("entry: %+v", added.Ban)
	}
	if kicked != 1 {
		t.Fatalf("listener calls: %d", kicked)
	}

	// Add a permanent session ban.
	w = f.do(req{method: "POST", path: "/admin/api/bans", bearer: testToken,
		body: `{"session":"0123456789abcdef0123456789abcdef","reason":"ban evasion"}`})
	if w.Code != http.StatusCreated {
		t.Fatalf("session ban: %d %s", w.Code, w.Body)
	}

	w = f.do(req{method: "GET", path: "/admin/api/bans", bearer: testToken})
	if w.Code != http.StatusOK {
		t.Fatalf("list: %d", w.Code)
	}
	var list struct {
		Bans []bans.Entry `json:"bans"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Bans) != 2 {
		t.Fatalf("list: %+v", list.Bans)
	}

	w = f.do(req{method: "DELETE", path: "/admin/api/bans/" + added.Ban.ID, bearer: testToken})
	if w.Code != http.StatusOK {
		t.Fatalf("remove: %d %s", w.Code, w.Body)
	}
	if len(tbl.List()) != 1 {
		t.Fatalf("after remove: %+v", tbl.List())
	}
	w = f.do(req{method: "DELETE", path: "/admin/api/bans/" + added.Ban.ID, bearer: testToken})
	if w.Code != http.StatusNotFound {
		t.Fatalf("remove missing: %d", w.Code)
	}

	// Bad input is rejected and audited.
	for _, body := range []string{
		`{"range":"not-an-address"}`,
		`{"reason":"nothing to ban"}`,
		`{"range":"203.0.113.9","duration_sec":-1}`,
		`{"range":"203.0.113.9","duration_sec":999999999}`,
		// A duration that overflows int64 nanoseconds must not wrap in range.
		`{"range":"203.0.113.9","duration_sec":9223372036854775807}`,
	} {
		if w := f.do(req{method: "POST", path: "/admin/api/bans", bearer: testToken, body: body}); w.Code != http.StatusBadRequest {
			t.Errorf("body %s: %d %s", body, w.Code, w.Body)
		}
	}

	// The audit log records the ban and unban with no session secret.
	var sawBan, sawUnban bool
	for _, e := range f.audit.entries(t) {
		if e.Action == "ban" {
			sawBan = true
		}
		if e.Action == "unban" {
			sawUnban = true
		}
	}
	if !sawBan || !sawUnban {
		t.Fatalf("audit: ban=%v unban=%v", sawBan, sawUnban)
	}
}

func TestBanEndpointsDisabled(t *testing.T) {
	f := newFixture(t, nil)
	if w := f.do(req{method: "GET", path: "/admin/api/bans", bearer: testToken}); w.Code != http.StatusNotImplemented {
		t.Fatalf("list without bans: %d", w.Code)
	}
	if w := f.do(req{method: "POST", path: "/admin/api/bans", bearer: testToken, body: `{"range":"203.0.113.9"}`}); w.Code != http.StatusNotImplemented {
		t.Fatalf("add without bans: %d", w.Code)
	}
}

func TestBanRequiresAuth(t *testing.T) {
	tbl, _ := bans.New(bans.Options{})
	f := newFixture(t, func(c *Config) { c.Bans = tbl })
	if w := f.do(req{method: "POST", path: "/admin/api/bans", body: `{"range":"203.0.113.9"}`}); w.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated ban: %d", w.Code)
	}
	if len(tbl.List()) != 0 {
		t.Fatal("unauthenticated ban was applied")
	}
	_ = time.Second
}
