package missions

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func write(t *testing.T, dir, name string, data []byte) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func hog(extra string) []byte { return append([]byte("DHF"), []byte(extra)...) }

func sum(b []byte) string { s := sha256.Sum256(b); return hex.EncodeToString(s[:]) }

func newServer(t *testing.T, c *Catalog) *httptest.Server {
	mux := http.NewServeMux()
	c.Register(mux)
	s := httptest.NewServer(mux)
	t.Cleanup(s.Close)
	return s
}

func get(t *testing.T, url string, hdr map[string]string) (*http.Response, []byte) {
	t.Helper()
	req, _ := http.NewRequest("GET", url, nil)
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var buf strings.Builder
	b := make([]byte, 4096)
	for {
		n, err := resp.Body.Read(b)
		buf.Write(b[:n])
		if err != nil {
			break
		}
	}
	return resp, []byte(buf.String())
}

func TestScanAndServe(t *testing.T) {
	dir := t.TempDir()
	h := hog("payload-one")
	write(t, dir, "alpha.mn2", []byte("name = Alpha Arena\ntype = normal\nnum_levels = 1\n"))
	write(t, dir, "alpha.hog", h)
	write(t, dir, "beta.msn", []byte("name = Beta\n"))
	write(t, dir, "beta.hog", hog("two"))
	write(t, dir, "orphan.msn", []byte("name = x\n"))
	write(t, dir, "Bad Name.msn", []byte("name = x\n"))
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if len(c.List()) != 2 {
		t.Fatalf("want 2 missions, got %d (skipped %+v)", len(c.List()), c.Skipped)
	}
	m, ok := c.Get("alpha")
	if !ok || m.Title != "Alpha Arena" || m.Game != "d2" || m.SHA256 != sum(h) {
		t.Fatalf("bad alpha: %+v", m)
	}
	if b, _ := c.Get("beta"); b.Game != "d1" {
		t.Fatalf("beta should be d1")
	}
	reasons := map[string]string{}
	for _, s := range c.Skipped {
		reasons[s.Name] = s.Reason
	}
	if reasons["orphan.msn"] == "" || reasons["Bad Name.msn"] == "" {
		t.Fatalf("expected skips, got %+v", reasons)
	}

	srv := newServer(t, c)
	resp, body := get(t, srv.URL+"/api/missions", nil)
	if resp.StatusCode != 200 {
		t.Fatal(resp.Status)
	}
	var list struct {
		Missions []listEntry `json:"missions"`
	}
	if err := json.Unmarshal(body, &list); err != nil || len(list.Missions) != 2 || list.Missions[0].Slug != "alpha" {
		t.Fatalf("bad list: %s", body)
	}
	resp, body = get(t, srv.URL+"/api/missions/alpha/manifest.json", nil)
	var man Mission
	if err := json.Unmarshal(body, &man); err != nil || len(man.Files) != 2 || man.Files[1].SHA256 != sum(h) {
		t.Fatalf("bad manifest: %s", body)
	}
	resp, body = get(t, srv.URL+"/api/missions/alpha/files/alpha.hog", nil)
	if resp.StatusCode != 200 || string(body) != string(h) {
		t.Fatalf("download failed: %d", resp.StatusCode)
	}
	if resp.Header.Get("ETag") != `"`+sum(h)+`"` || !strings.Contains(resp.Header.Get("Cache-Control"), "max-age") {
		t.Fatalf("bad headers: %v", resp.Header)
	}
	resp, _ = get(t, srv.URL+"/api/missions/alpha/files/alpha.hog", map[string]string{"If-None-Match": `"` + sum(h) + `"`})
	if resp.StatusCode != http.StatusNotModified {
		t.Fatalf("expected 304, got %d", resp.StatusCode)
	}
}

func TestRejectsBadFiles(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "nomagic.mn2", []byte("name = x\n"))
	write(t, dir, "nomagic.hog", []byte("XXXX data"))
	write(t, dir, "big.mn2", []byte("name = x\n"))
	write(t, dir, "big.hog", hog(strings.Repeat("a", 2000)))
	write(t, dir, "empty.mn2", []byte("name = x\n"))
	write(t, dir, "empty.hog", nil)
	write(t, dir, "UPPER.mn2", []byte("name = x\n"))
	write(t, dir, "UPPER.hog", hog("x"))
	write(t, dir, "ok.mn2", []byte("name = ok\n"))
	write(t, dir, "ok.hog", hog("x"))
	os.Mkdir(filepath.Join(dir, "sub.mn2"), 0o755) // directory with mission extension
	c, err := Scan(dir, Options{MaxFileSize: 1000})
	if err != nil {
		t.Fatal(err)
	}
	if len(c.List()) != 1 || c.List()[0].Slug != "ok" {
		t.Fatalf("only 'ok' expected, got %d; skipped %+v", len(c.List()), c.Skipped)
	}
	if len(c.Skipped) < 5 {
		t.Fatalf("expected >=5 skips: %+v", c.Skipped)
	}
}

func TestSymlinkRejected(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	write(t, outside, "secret.hog", hog("secret"))
	write(t, dir, "link.mn2", []byte("name = x\n"))
	if err := os.Symlink(filepath.Join(outside, "secret.hog"), filepath.Join(dir, "link.hog")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	write(t, dir, "real.mn2", []byte("name = x\n"))
	write(t, dir, "real.hog", hog("r"))
	if err := os.Symlink(filepath.Join(outside, "secret.hog"), filepath.Join(dir, "evil.hog")); err != nil {
		t.Skip(err)
	}
	write(t, outside, "evil.mn2", []byte("name = x\n"))
	if err := os.Symlink(filepath.Join(outside, "evil.mn2"), filepath.Join(dir, "evil.mn2")); err != nil {
		t.Skip(err)
	}
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if len(c.List()) != 1 || c.List()[0].Slug != "real" {
		t.Fatalf("symlinked missions must be rejected, got %+v", c.List())
	}
}

func TestSwappedForSymlinkAfterScan(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	write(t, outside, "secret", []byte("DHFsecret!"))
	write(t, dir, "a.mn2", []byte("name = a\n"))
	write(t, dir, "a.hog", hog("x"))
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, "a.hog")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "secret"), filepath.Join(dir, "a.hog")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	srv := newServer(t, c)
	resp, body := get(t, srv.URL+"/api/missions/a/files/a.hog", nil)
	if resp.StatusCode == 200 || strings.Contains(string(body), "secret") {
		t.Fatalf("served swapped symlink: %d %q", resp.StatusCode, body)
	}
}

func TestPathTraversalRejected(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "a.mn2", []byte("name = a\n"))
	write(t, dir, "a.hog", hog("x"))
	write(t, filepath.Dir(dir), "outside.txt", []byte("outside"))
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	srv := newServer(t, c)
	bad := []string{
		"/api/missions/a/files/..%2f..%2foutside.txt",
		"/api/missions/a/files/../outside.txt",
		"/api/missions/..%2f/files/a.hog",
		"/api/missions/a/files/a.hog%00.txt",
		"/api/missions/a/files/%2e%2e%5coutside.txt",
		"/api/missions/a/files/a.mn2/..",
		"/api/missions/A/files/a.hog",
		"/api/missions/a/files/A.HOG",
		"/api/missions/a/files/",
		"/api/missions/nonexistent/manifest.json",
		"/api/missions/a/files/missing.hog",
		"/api/missions/%2e%2e/manifest.json",
	}
	for _, p := range bad {
		resp, body := get(t, srv.URL+p, nil)
		if resp.StatusCode == 200 {
			t.Errorf("%s -> 200 %q", p, body)
		}
		if strings.Contains(string(body), "outside") {
			t.Errorf("%s leaked outside file", p)
		}
	}
	// Catalog lookups themselves
	for _, s := range []string{"../a", "a/b", "", "A", "a b", strings.Repeat("a", 40)} {
		if _, ok := c.Get(s); ok {
			t.Errorf("Get(%q) should fail", s)
		}
	}
}

func TestRealStagedMissions(t *testing.T) {
	for _, tc := range []struct {
		sub  string
		want []string
		game string
	}{
		{"d2", []string{"adak", "athena2", "minerva", "minerva2", "shootout", "stadium"}, "d2"},
		{"d1", []string{"holesky1"}, "d1"},
	} {
		dir := filepath.Join("..", "..", "..", "shareware-data", "missions", tc.sub)
		if _, err := os.Stat(dir); err != nil {
			t.Skipf("staged missions not present: %v", err)
		}
		c, err := Scan(dir, Options{})
		if err != nil {
			t.Fatal(err)
		}
		if len(c.List()) != len(tc.want) {
			t.Fatalf("%s: got %d missions, skipped %+v", tc.sub, len(c.List()), c.Skipped)
		}
		for i, slug := range tc.want {
			m := c.List()[i]
			if m.Slug != slug || m.Game != tc.game || len(m.SHA256) != 64 || m.Title == "" {
				t.Errorf("%s: bad entry %+v", tc.sub, m)
			}
		}
	}
}
