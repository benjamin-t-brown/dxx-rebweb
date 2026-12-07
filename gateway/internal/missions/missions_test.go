package missions

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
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

func hog(extra string) []byte {
	b := []byte("DHF")
	entry := make([]byte, 17)
	copy(entry[:13], "payload.bin")
	binary.LittleEndian.PutUint32(entry[13:], uint32(len(extra)))
	return append(append(b, entry...), []byte(extra)...)
}

func hogWithLevels(names ...string) []byte {
	b := []byte("DHF")
	for _, name := range names {
		entry := make([]byte, 17)
		copy(entry[:13], name)
		level := make([]byte, 32)
		binary.LittleEndian.PutUint32(level[0:4], 0x504c564c)
		version := uint32(1)
		if strings.HasSuffix(name, ".sl2") {
			version = 5
		}
		binary.LittleEndian.PutUint32(level[4:8], version)
		binary.LittleEndian.PutUint32(level[8:12], 28)
		binary.LittleEndian.PutUint32(level[12:16], 30)
		if version == 5 {
			copy(level[16:], "groupa.256\n")
		}
		binary.LittleEndian.PutUint32(entry[13:], uint32(len(level)))
		b = append(b, entry...)
		b = append(b, level...)
	}
	return b
}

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
	h := hogWithLevels("alpha.rl2")
	write(t, dir, "alpha.mn2", []byte("name = Alpha Arena\ntype = normal\nnum_levels = 1\nalpha.rl2\n"))
	write(t, dir, "alpha.hog", hogWithLevels("alpha.rl2"))
	write(t, dir, "beta.msn", []byte("name = Beta\nnum_levels = 1\nbeta.rdl\n"))
	write(t, dir, "beta.hog", hogWithLevels("beta.rdl"))
	write(t, dir, "orphan.msn", []byte("name = x\nnum_levels = 1\n"))
	write(t, dir, "Bad Name.msn", []byte("name = x\nnum_levels = 1\n"))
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

func TestSharewareLevelFormatsAndCommentedCount(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "one.mn2", []byte("name = One\nnum_levels = 1 ; regular levels\none.sl2\n"))
	write(t, dir, "one.hog", hogWithLevels("one.sl2"))
	c, err := Scan(dir, Options{})
	if err != nil || len(c.List()) != 1 {
		t.Fatalf("scan: catalog=%v err=%v", c.List(), err)
	}
	if got := c.List()[0]; got.LevelCount != 1 || !got.SharewareCompatible {
		t.Fatalf("shareware metadata: %+v", got)
	}
	if parseLevelCount("num_levels = 2 ; regular levels") != 2 {
		t.Fatal("trailing descriptor comment was not accepted")
	}
	for _, line := range []string{"NUM_LEVELS   = 2", "num_levels\t= 2"} {
		if got := parseLevelCount(line); got != 2 {
			t.Errorf("parseLevelCount(%q) = %d, want 2", line, got)
		}
	}
	if got := parseLevelCount(" num_levels\t= 2"); got != 0 {
		t.Errorf("indented directive parsed as %d; engine ignores it", got)
	}
}

func TestLevelCountLaterValidDeclarationOverrides(t *testing.T) {
	dir := t.TempDir()
	desc := "name = Override\nNUM_LEVELS   = 2\nold1.rl2\nold2.rl2\nnum_levels = 1\nfinal.rl2\n"
	write(t, dir, "override.mn2", []byte(desc))
	write(t, dir, "override.hog", hogWithLevels("old1.rl2", "old2.rl2", "final.rl2"))
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	m, ok := c.Get("override")
	if !ok || m.LevelCount != 1 {
		t.Fatalf("later valid declaration should override earlier count: mission=%+v skipped=%+v", m, c.Skipped)
	}
	if parseLevelCount("num_levels = invalid") != 0 {
		t.Fatal("invalid declaration should not override a valid count")
	}
}

func TestCROnlyDescriptorAndFinalZeroOverride(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "cronly.mn2", []byte("name = CR only\rnum_levels = 1\rcronly.rl2\r"))
	write(t, dir, "cronly.hog", hogWithLevels("cronly.rl2"))
	write(t, dir, "zero_override.mn2", []byte("name = Zero override\rnum_levels = 1\rvalid.rl2\rnum_levels = 0\r"))
	write(t, dir, "zero_override.hog", hogWithLevels("valid.rl2"))
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	mission, ok := c.Get("cronly")
	if !ok || mission.LevelCount != 1 {
		t.Fatalf("CR-only descriptor not parsed: mission=%+v skipped=%+v", mission, c.Skipped)
	}
	if _, ok := c.Get("zero_override"); ok {
		t.Fatal("final zero-level declaration should exclude mission")
	}
	if got, found := parseLevelDirective("num_levels = 0"); !found || got != 0 {
		t.Fatalf("zero declaration = (%d, %t), want (0, true)", got, found)
	}
}

func TestIndentedLevelCountDoesNotOverrideValidDeclaration(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "indented.mn2", []byte("name = Indented\nnum_levels = 1\nvalid.rl2\n num_levels = 2\nmissing1.rl2\nmissing2.rl2\n"))
	write(t, dir, "indented.hog", hogWithLevels("valid.rl2"))
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	m, ok := c.Get("indented")
	if !ok || m.LevelCount != 1 {
		t.Fatalf("indented declaration changed engine level count: mission=%+v skipped=%+v", m, c.Skipped)
	}
}

func TestSharewareCompatibilityMatchesDeclaredLevels(t *testing.T) {
	for _, tc := range []struct{ game, ext string }{{"d1", ".sdl"}, {"d2", ".sl2"}} {
		t.Run(tc.game, func(t *testing.T) {
			valid := hogEntry{name: "declared" + tc.ext, data: make([]byte, 32)}
			binary.LittleEndian.PutUint32(valid.data[0:4], 0x504c564c)
			version := uint32(1)
			if tc.game == "d2" {
				version = 5
			}
			binary.LittleEndian.PutUint32(valid.data[4:8], version)
			binary.LittleEndian.PutUint32(valid.data[8:12], 28)
			binary.LittleEndian.PutUint32(valid.data[12:16], 30)
			if tc.game == "d2" {
				copy(valid.data[16:], "groupa.256\n")
			}
			if !hogHasSharewareLevels([]string{"declared" + tc.ext}, []hogEntry{valid, {name: "unrelated" + tc.ext}}, tc.game, 1) {
				t.Fatal("matching declared shareware level was rejected")
			}
			if hogHasSharewareLevels([]string{"missing" + tc.ext}, []hogEntry{{name: "unrelated" + tc.ext}}, tc.game, 1) {
				t.Fatal("unrelated shareware level made mission compatible")
			}
			other := ".rl2"
			if hogHasSharewareLevels([]string{"declared" + other}, []hogEntry{{name: "declared" + other, data: valid.data}}, tc.game, 1) {
				t.Fatal("retail level format made mission shareware compatible")
			}
			bad := valid
			bad.data = append([]byte(nil), valid.data...)
			binary.LittleEndian.PutUint32(bad.data[4:8], 7)
			if hogHasSharewareLevels([]string{"declared" + tc.ext}, []hogEntry{bad}, tc.game, 1) {
				t.Fatal("unsupported level version made mission shareware compatible")
			}
			if tc.game == "d2" {
				badPalette := valid
				badPalette.data = append([]byte(nil), valid.data...)
				copy(badPalette.data[16:], "groupb.256\n")
				if hogHasSharewareLevels([]string{"declared" + tc.ext}, []hogEntry{badPalette}, tc.game, 1) {
					t.Fatal("wrong D2 shareware palette made mission compatible")
				}
			}
		})
	}
}

func TestCatalogRejectsMissingAndOverlongDeclaredLevels(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "missing.mn2", []byte("name = Missing\nnum_levels = 1\nmissing.rl2\n"))
	write(t, dir, "missing.hog", hogWithLevels("other.rl2"))
	write(t, dir, "toolong.mn2", []byte("name = Too Long\nnum_levels = 1\nlevelname123.rl2\n"))
	write(t, dir, "toolong.hog", hogWithLevels("levelname123.rl2"))
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if len(c.List()) != 0 {
		t.Fatalf("incompatible missions were advertised: %+v", c.List())
	}
}

func TestCatalogRejectsMissionWithMalformedDeclaredLevel(t *testing.T) {
	valid := make([]byte, 32)
	binary.LittleEndian.PutUint32(valid[0:4], 0x504c564c)
	binary.LittleEndian.PutUint32(valid[4:8], 1)
	binary.LittleEndian.PutUint32(valid[8:12], 28)
	binary.LittleEndian.PutUint32(valid[12:16], 30)
	entries := []hogEntry{{name: "valid.rdl", data: valid}, {name: "broken.rdl", data: nil}}
	if !validDeclaredLevels([]string{"valid.rdl"}, entries, 1) {
		t.Fatal("valid declared level was rejected")
	}
	if validDeclaredLevels([]string{"valid.rdl", "broken.rdl"}, entries, 2) {
		t.Fatal("mission with malformed declared level was advertised")
	}
}

func TestParseHOGEntriesRejectsInvalidLengths(t *testing.T) {
	oversized := append([]byte("DHF"), make([]byte, 17)...)
	binary.LittleEndian.PutUint32(oversized[16:20], ^uint32(0))
	if _, err := parseHOGEntries(oversized); err == nil {
		t.Fatal("accepted oversized HOG entry length")
	}
	if _, err := parseHOGEntries([]byte("DHFshort")); err == nil {
		t.Fatal("accepted truncated HOG directory entry")
	}
}

func TestRejectsBadFiles(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "nomagic.mn2", []byte("name = x\nnum_levels = 1\n"))
	write(t, dir, "nomagic.hog", []byte("XXXX data"))
	write(t, dir, "big.mn2", []byte("name = x\nnum_levels = 1\n"))
	write(t, dir, "big.hog", hog(strings.Repeat("a", 2000)))
	write(t, dir, "empty.mn2", []byte("name = x\nnum_levels = 1\n"))
	write(t, dir, "empty.hog", nil)
	write(t, dir, "UPPER.mn2", []byte("name = x\nnum_levels = 1\n"))
	write(t, dir, "UPPER.hog", hog("x"))
	write(t, dir, "ok.mn2", []byte("name = ok\nnum_levels = 1\nok.rl2\n"))
	write(t, dir, "ok.hog", hogWithLevels("ok.rl2"))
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
	write(t, dir, "link.mn2", []byte("name = x\nnum_levels = 1\n"))
	if err := os.Symlink(filepath.Join(outside, "secret.hog"), filepath.Join(dir, "link.hog")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	write(t, dir, "real.mn2", []byte("name = x\nnum_levels = 1\n"))
	write(t, dir, "real.hog", hog("r"))
	if err := os.Symlink(filepath.Join(outside, "secret.hog"), filepath.Join(dir, "evil.hog")); err != nil {
		t.Skip(err)
	}
	write(t, outside, "evil.mn2", []byte("name = x\nnum_levels = 1\n"))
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
	write(t, dir, "a.mn2", []byte("name = a\nnum_levels = 1\n"))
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
	write(t, dir, "a.mn2", []byte("name = a\nnum_levels = 1\n"))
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

func TestLevelCountParsed(t *testing.T) {
	dir := t.TempDir()
	multiDesc := "name = Multi\r\ntype = normal\r\nnum_levels = 24\r\n"
	multiLevels := make([]string, 0, 24)
	for i := 1; i <= 24; i++ {
		name := fmt.Sprintf("m%02d.rl2", i)
		multiLevels = append(multiLevels, name)
		multiDesc += name + "\r\n"
	}
	write(t, dir, "multi.mn2", []byte(multiDesc))
	write(t, dir, "multi.hog", hogWithLevels(multiLevels...))
	write(t, dir, "none.mn2", []byte("name = None\ntype = normal\n"))
	write(t, dir, "none.hog", hog("n"))
	write(t, dir, "zero.mn2", []byte("name = Zero\nnum_levels = 0\n"))
	write(t, dir, "zero.hog", hog("z"))
	write(t, dir, "huge.mn2", []byte("name = Huge\nnum_levels = 128\n"))
	write(t, dir, "huge.hog", hog("h"))
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	m, ok := c.Get("multi")
	if !ok || m.LevelCount != 24 || m.Title != "Multi" {
		t.Fatalf("bad multi: %+v (skipped %+v)", m, c.Skipped)
	}
	if len(c.List()) != 1 {
		t.Fatalf("only multi expected, got %+v", c.List())
	}
	reasons := map[string]string{}
	for _, s := range c.Skipped {
		reasons[s.Name] = s.Reason
	}
	for _, name := range []string{"none.mn2", "zero.mn2", "huge.mn2"} {
		if reasons[name] != "missing or invalid num_levels" {
			t.Errorf("%s: want num_levels skip, got %q", name, reasons[name])
		}
	}
	srv := newServer(t, c)
	_, body := get(t, srv.URL+"/api/missions/multi/manifest.json", nil)
	var man Mission
	if err := json.Unmarshal(body, &man); err != nil || man.LevelCount != 24 {
		t.Fatalf("manifest should carry level_count: %s", body)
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
			if m.Slug != slug || m.Game != tc.game || len(m.SHA256) != 64 || m.Title == "" || m.LevelCount < 1 {
				t.Errorf("%s: bad entry %+v", tc.sub, m)
			}
		}
	}
}

// levelWithPalette builds a PLVL header whose palette record is palette, with
// the mine data starting at mine.
func levelWithPalette(version, mine uint32, palette string) []byte {
	level := make([]byte, 40)
	binary.LittleEndian.PutUint32(level[0:4], 0x504c564c)
	binary.LittleEndian.PutUint32(level[4:8], version)
	binary.LittleEndian.PutUint32(level[8:12], mine)
	binary.LittleEndian.PutUint32(level[12:16], 36)
	copy(level[16:], palette)
	return level
}

func hogWithEntry(name string, data []byte) []byte {
	entry := make([]byte, 17)
	copy(entry[:13], name)
	binary.LittleEndian.PutUint32(entry[13:], uint32(len(data)))
	return append(append([]byte("DHF"), entry...), data...)
}

func TestBuiltinCampaignSlugsAreReserved(t *testing.T) {
	dir := t.TempDir()
	for _, slug := range []string{"d2", "d2demo"} {
		write(t, dir, slug+".mn2", []byte("name = Impostor\nnum_levels = 1\nimp.rl2\n"))
		write(t, dir, slug+".hog", hogWithLevels("imp.rl2"))
	}
	write(t, dir, "descent.msn", []byte("name = Impostor\nnum_levels = 1\nimp.rdl\n"))
	write(t, dir, "descent.hog", hogWithLevels("imp.rdl"))
	write(t, dir, "d2x.mn2", []byte("name = Fine\nnum_levels = 1\nimp.rl2\n"))
	write(t, dir, "d2x.hog", hogWithLevels("imp.rl2"))
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if got := c.List(); len(got) != 1 || got[0].Slug != "d2x" {
		t.Fatalf("only d2x may be catalogued, got %+v (skipped %+v)", got, c.Skipped)
	}
	reasons := map[string]string{}
	for _, s := range c.Skipped {
		reasons[s.Name] = s.Reason
	}
	for _, name := range []string{"d2.mn2", "d2demo.mn2", "descent.msn"} {
		if reasons[name] != "slug is reserved for a built-in campaign" {
			t.Errorf("%s: want reserved-slug skip, got %q", name, reasons[name])
		}
	}
}

func TestEngineRecordTerminatorsInDescriptor(t *testing.T) {
	dir := t.TempDir()
	// The engine ends a record at NUL as well as at LF or CR.
	write(t, dir, "nul.mn2", []byte("name = Nul Separated\x00type = normal\x00num_levels = 1\x00nul1.rl2\x00"))
	write(t, dir, "nul.hog", hogWithLevels("nul1.rl2"))
	// An indented level record names no level, so the declaration cannot be satisfied.
	write(t, dir, "indent.mn2", []byte("name = Indented\nnum_levels = 1\n  ind1.rl2\n"))
	write(t, dir, "indent.hog", hogWithLevels("ind1.rl2"))
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if m, ok := c.Get("nul"); !ok || m.LevelCount != 1 || m.Title != "Nul Separated" {
		t.Fatalf("NUL-separated descriptor not catalogued: %+v (skipped %+v)", m, c.Skipped)
	}
	if _, ok := c.Get("indent"); ok {
		t.Fatal("indented level record was accepted")
	}
}

func TestSharewarePaletteFollowsEngineRecordRules(t *testing.T) {
	dir := t.TempDir()
	// The engine reads the palette name up to CR, LF or NUL, and it must end
	// before the mine data (offset 28 here).
	cases := map[string]struct {
		palette   string
		mine      uint32
		shareware bool
	}{
		"cr":       {"groupa.256\r", 28, true},
		"nul":      {"groupa.256\x00", 28, true},
		"upper":    {"GROUPA.256\n", 28, true},
		"trailing": {"groupa.256 \n", 28, false},
		"pastmine": {"groupa.256\n", 16, false},
	}
	for slug, tc := range cases {
		write(t, dir, slug+".mn2", []byte("name = "+slug+"\nnum_levels = 1\n"+slug+".sl2\n"))
		write(t, dir, slug+".hog", hogWithEntry(slug+".sl2", levelWithPalette(5, tc.mine, tc.palette)))
	}
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	for slug, tc := range cases {
		m, ok := c.Get(slug)
		if !ok {
			t.Errorf("%s: mission not catalogued (skipped %+v)", slug, c.Skipped)
			continue
		}
		if m.SharewareCompatible != tc.shareware {
			t.Errorf("%s: shareware compatible = %v, want %v", slug, m.SharewareCompatible, tc.shareware)
		}
	}
}

func TestNumLevelsDirectiveFollowsEngineParser(t *testing.T) {
	cases := []struct {
		line string
		n    int
		ok   bool
	}{
		{"num_levels = 3", 3, true},
		{"NUM_LEVELS   = 3", 3, true},
		{"num_levels = +3", 3, true},
		{"num_levels = 3 ; regular levels", 3, true},
		{"num_levels = ; comment only", 0, true},
		{"num_levels = 0", 0, true},
		{"num_levels = -0", 0, true},
		{"num_levels_extra = 2", 2, true},
		{"num_levels = -1", 0, false},
		{"num_levels = 128", 0, false},
		{"num_levels = 99999999999999999999", 0, false},
		{"num_levels = 3x", 0, false},
		{"num_levels = 3 abc", 0, false},
		{"num_levels =", 0, false},
		{"num_levels = ", 0, false},
		{" num_levels = 2", 0, false},
	}
	for _, tc := range cases {
		n, ok := parseLevelDirective(tc.line)
		if n != tc.n || ok != tc.ok {
			t.Errorf("parseLevelDirective(%q) = (%d, %v), want (%d, %v)", tc.line, n, ok, tc.n, tc.ok)
		}
	}
}

func TestCommentOnlyLevelCountOverridesToZero(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "zeroed.mn2", []byte("name = Zeroed\nnum_levels = 2\nz1.rl2\nz2.rl2\nnum_levels = ; no levels\n"))
	write(t, dir, "zeroed.hog", hogWithLevels("z1.rl2", "z2.rl2"))
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := c.Get("zeroed"); ok {
		t.Fatal("mission whose final declaration is a zero override was catalogued")
	}
	if len(c.Skipped) != 1 || c.Skipped[0].Reason != "missing or invalid num_levels" {
		t.Fatalf("want num_levels skip, got %+v", c.Skipped)
	}
}

func TestDescriptorMustBeginWithNameLine(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "late.mn2", []byte("type = normal\nname = Late\nnum_levels = 1\nlate.rl2\n"))
	write(t, dir, "late.hog", hogWithLevels("late.rl2"))
	write(t, dir, "xname.mn2", []byte("xname = Extended\nnum_levels = 1\nx.rl2\n"))
	write(t, dir, "xname.hog", hogWithLevels("x.rl2"))
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := c.Get("late"); ok {
		t.Fatal("name line after another record was catalogued")
	}
	if _, ok := c.Get("xname"); !ok {
		t.Fatalf("extended .mn2 name key was refused: %+v", c.Skipped)
	}
}

func TestAnarchyOnlyMissionIsFlagged(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "brawl.mn2", []byte("name = Brawl\ntype = anarchy\nnum_levels = 1\nbrawl1.rl2\n"))
	write(t, dir, "brawl.hog", hogWithLevels("brawl1.rl2"))
	write(t, dir, "coop.mn2", []byte("name = Coop\ntype = normal\nnum_levels = 1\ncoop1.rl2\n"))
	write(t, dir, "coop.hog", hogWithLevels("coop1.rl2"))
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if m, ok := c.Get("brawl"); !ok || !m.AnarchyOnly {
		t.Fatalf("anarchy-only mission not flagged: %+v", m)
	}
	if m, ok := c.Get("coop"); !ok || m.AnarchyOnly {
		t.Fatalf("normal mission flagged as anarchy-only: %+v", m)
	}
}

func TestLevelNameRecordsAreNotDirectives(t *testing.T) {
	dir := t.TempDir()
	// The engine reads the line after a declaration as a level name even when
	// it looks like a directive, so the declared count of 1 stands.
	write(t, dir, "named.mn2", []byte("name = Consumed\nnum_levels = 1\nnum_levels = 0\n"))
	write(t, dir, "named.hog", hogWithLevels("num_levels"))
	c, err := Scan(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if m, ok := c.Get("named"); !ok || m.LevelCount != 1 {
		t.Fatalf("level-name record was read as a directive: %+v (skipped %+v)", m, c.Skipped)
	}
}
