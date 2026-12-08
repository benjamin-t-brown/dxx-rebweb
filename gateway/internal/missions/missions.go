// Package missions builds a validated, hashed catalog of multiplayer missions
// and serves it read-only.
//
// Only files that passed validation at scan time are ever served, and they are
// found by exact lookup in the catalog.  A request path is never joined to a
// directory, so path traversal is not expressible.
package missions

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	// DefaultPack is the pack of the curated custom-mission folders shipped
	// with a Descent installation (the engine's missions/ directory).
	DefaultPack = "default"
	// RetailPack marks stock missions shipped with retail game data.
	RetailPack = "retail"
)

const (
	// DefaultMaxFileSize caps any single served file.
	DefaultMaxFileSize int64 = 64 << 20
	// MaxDescriptorSize caps the .msn/.mn2 text file.
	MaxDescriptorSize int64 = 64 << 10
	hogMagic                = "DHF"
	// maxLevelsPerMission is the engine's MAX_LEVELS_PER_MISSION.
	maxLevelsPerMission = 127
)

// slugRe is the strict mission slug: lowercase, digits, '_' and '-'.
var slugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

// builtinSlugs are the campaign names the engine resolves before it looks in
// the mission folder: "descent" (D1), "d2" and "d2demo" (D2). A community
// mission with one of these slugs would silently play the campaign instead.
var builtinSlugs = map[string]bool{"descent": true, "d2": true, "d2demo": true}

// cSpace is the set the engine's C isspace() treats as white space.
const cSpace = " \t\n\v\f\r"

// ValidSlug reports whether s is an acceptable mission slug.
func ValidSlug(s string) bool { return slugRe.MatchString(s) }

// File is one downloadable file of a mission.
type File struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
	URL    string `json:"url"`

	path    string
	modTime time.Time
}

// Mission is a validated mission: either a .msn/.mn2 descriptor paired with a
// .hog, or a descriptor with loose .rdl/.rl2 level files beside it.
type Mission struct {
	Slug  string `json:"slug"`
	Title string `json:"title"`
	// Game is "d1" for .msn missions and "d2" for .mn2 missions.
	Game string `json:"game"`
	// Pack groups missions into a small, selectable list.  "default" is the
	// curated custom-mission folder; "retail" is stock retail content.  A
	// deployment may configure further tags.
	Pack string `json:"pack"`
	// LevelCount is the descriptor's num_levels: the regular levels a player
	// may start at, 1 to LevelCount.
	LevelCount int `json:"level_count"`
	// SharewareCompatible indicates every regular level is in a shareware
	// loadable format (.sdl for D1, .sl2 for D2).
	SharewareCompatible bool `json:"shareware_compatible,omitempty"`
	// AnarchyOnly marks a descriptor whose second line is "type = anarchy".
	// The engine refuses such a mission in Cooperative games.
	AnarchyOnly bool `json:"anarchy_only,omitempty"`
	// SHA256 identifies the mission data: the .hog hash, or the descriptor's
	// hash for a loose-level mission (matching the engine's mission digest).
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
	Files  []File `json:"files"`
}

// Skipped records a candidate file that was rejected during scanning.
type Skipped struct {
	Name   string
	Reason string
}

// Source is one scanned directory of missions.  Every mission found there is
// tagged with Pack so the browser can offer a compact pack selector.
type Source struct {
	Dir  string `json:"dir"`
	Pack string `json:"pack"`
}

// Options tunes scanning.
type Options struct {
	MaxFileSize int64
	// Sources are scanned in order.  When empty, the directory passed to Scan
	// is the single "default" source.
	Sources []Source
}

// Catalog is an immutable set of validated missions.
type Catalog struct {
	missions map[string]*Mission
	order    []*Mission
	Skipped  []Skipped
}

// Scan validates every mission in dir and tags them with the default pack.
func Scan(dir string, opts Options) (*Catalog, error) {
	return ScanSources([]Source{{Dir: dir, Pack: DefaultPack}}, opts)
}

// ScanSources validates the missions of every source in order.  Rejected files
// are recorded in Catalog.Skipped rather than failing the scan.  Symlinks and
// non-regular files are never followed or served; one level of pack
// subdirectories is scanned (see scanSubdirs).  An unreadable first source is
// an error; a later missing source is recorded and skipped, so an optional
// retail or add-on folder may be absent.
func ScanSources(sources []Source, opts Options) (*Catalog, error) {
	if opts.MaxFileSize <= 0 {
		opts.MaxFileSize = DefaultMaxFileSize
	}
	c := &Catalog{missions: map[string]*Mission{}}
	scanned := 0
	for _, src := range sources {
		dir := strings.TrimSpace(src.Dir)
		if dir == "" {
			continue
		}
		root, err := filepath.EvalSymlinks(dir)
		if err != nil {
			if scanned == 0 {
				return nil, err
			}
			c.Skipped = append(c.Skipped, Skipped{dir, "unreadable mission source: " + err.Error()})
			continue
		}
		entries, err := os.ReadDir(root)
		if err != nil {
			if scanned == 0 {
				return nil, err
			}
			c.Skipped = append(c.Skipped, Skipped{dir, "unreadable mission source: " + err.Error()})
			continue
		}
		c.scanDir(root, entries, normalizePack(src.Pack), opts)
		c.scanSubdirs(root, entries, normalizePack(src.Pack), opts)
		scanned++
	}
	if scanned == 0 {
		return nil, fmt.Errorf("missions: no readable mission sources configured")
	}
	sort.Slice(c.order, func(i, j int) bool { return c.order[i].Slug < c.order[j].Slug })
	return c, nil
}

// normalizePack keeps a configured pack tag URL/JSON friendly.
func normalizePack(pack string) string {
	pack = strings.ToLower(strings.TrimSpace(pack))
	if pack == "" {
		return DefaultPack
	}
	var b strings.Builder
	for _, r := range pack {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 || b.Len() > 24 {
		return DefaultPack
	}
	return b.String()
}

// scanDir adds the missions of one directory to the catalog.
func (c *Catalog) scanDir(root string, entries []os.DirEntry, pack string, opts Options) {
	// File names are matched case-insensitively: Descent mission folders are
	// a mix of upper and lower case, and Windows installs rely on that.
	names := map[string]os.DirEntry{}
	for _, e := range entries {
		lower := strings.ToLower(e.Name())
		if _, dup := names[lower]; !dup {
			names[lower] = e
		}
	}
	skip := func(name, reason string) { c.Skipped = append(c.Skipped, Skipped{name, reason}) }

	for _, e := range entries {
		name := e.Name()
		if e.IsDir() {
			continue
		}
		ext := strings.ToLower(filepath.Ext(name))
		if ext != ".msn" && ext != ".mn2" {
			continue
		}
		base := strings.ToLower(strings.TrimSuffix(name, filepath.Ext(name)))
		if !ValidSlug(base) {
			skip(name, "invalid mission slug")
			continue
		}
		if builtinSlugs[base] {
			skip(name, "slug is reserved for a built-in campaign")
			continue
		}
		if _, dup := c.missions[base]; dup {
			skip(name, "duplicate slug in this catalog")
			continue
		}
		desc, info, err := scanFile(root, name, MaxDescriptorSize, "")
		if err != nil {
			skip(name, err.Error())
			continue
		}
		// The engine drops a descriptor whose first record is not a name line.
		if !engineNameLine(info.firstLine, ext == ".mn2") {
			skip(name, "descriptor does not begin with a name line")
			continue
		}
		if info.levels == 0 {
			skip(name, "missing or invalid num_levels")
			continue
		}
		game := "d1"
		if ext == ".mn2" {
			game = "d2"
		}
		desc.URL = fileURL(base, name)
		files := []*File{desc}
		var sharewareCompatible bool
		// The engine identifies a mission by its .hog, or by its descriptor
		// when the level files are loose.  Keep that hash so a web client's
		// mid-game mission fetch matches the host's advertised digest.
		sha := desc.SHA256
		if hogEntry, ok := names[base+".hog"]; ok && !hogEntry.IsDir() {
			hog, hogInfo, err := scanFile(root, hogEntry.Name(), opts.MaxFileSize, hogMagic)
			if err != nil {
				skip(hogEntry.Name(), err.Error())
				continue
			}
			if !validDeclaredLevels(info.levelNames, hogInfo.hogEntries, info.levels) {
				skip(name, fmt.Sprintf("declared regular levels are missing, malformed, or exceed engine filename limits (found %d of %d)", len(info.levelNames), info.levels))
				continue
			}
			hog.URL = fileURL(base, hogEntry.Name())
			files = append(files, hog)
			sha = hog.SHA256
			sharewareCompatible = hogHasSharewareLevels(info.levelNames, hogInfo.hogEntries, game, info.levels)
		} else {
			// A loose mission is a descriptor with its level files beside it,
			// as with the D1 MINERVA and TILEMMA packs.  The engine resolves a
			// level name through the missions search path, which the dedicated
			// server mounts with -add-missions-dir.
			levels, ok, err := scanLooseLevels(root, names, base, info.levelNames, info.levels, game, opts.MaxFileSize)
			if err != nil {
				skip(name, err.Error())
				continue
			}
			sharewareCompatible = ok
			files = append(files, levels...)
		}
		title := info.title
		if title == "" {
			title = base
		}
		var size int64
		for _, f := range files {
			size += f.Size
		}
		m := &Mission{Slug: base, Title: title, Game: game, Pack: pack, LevelCount: info.levels,
			SharewareCompatible: sharewareCompatible, AnarchyOnly: info.anarchyOnly, SHA256: sha, Size: size,
			Files: derefFiles(files)}
		c.missions[base] = m
		c.order = append(c.order, m)
	}
}

// scanSubdirs treats one level of subdirectories as mission packs: the folder
// name tags its missions, which lets a single mounted /data/missions tree carry
// the default catalog and optional retail/add-on packs.  A d1/ or d2/ folder
// keeps its parent's pack, since it is a game split rather than a pack.
func (c *Catalog) scanSubdirs(root string, entries []os.DirEntry, basePack string, opts Options) {
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		pack := normalizePack(e.Name())
		if pack == "d1" || pack == "d2" {
			pack = basePack
		}
		sub := filepath.Join(root, e.Name())
		subEntries, err := os.ReadDir(sub)
		if err != nil {
			c.Skipped = append(c.Skipped, Skipped{sub, "unreadable mission pack: " + err.Error()})
			continue
		}
		c.scanDir(sub, subEntries, pack, opts)
	}
}

func derefFiles(files []*File) []File {
	out := make([]File, 0, len(files))
	for _, f := range files {
		out = append(out, *f)
	}
	return out
}

// scanLooseLevels validates and hashes the level files a descriptor names.
// The files are regular siblings, matched case-insensitively.  The returned
// bool reports shareware compatibility.
func scanLooseLevels(root string, names map[string]os.DirEntry, slug string, levelNames []string, levels int, game string, maxSize int64) ([]*File, bool, error) {
	if levels < 1 || len(levelNames) != levels {
		return nil, false, fmt.Errorf("declared regular levels are missing or malformed (found %d of %d)", len(levelNames), levels)
	}
	allowed := map[string]bool{".rdl": true, ".sdl": true}
	sharewareExt := ".sdl"
	if game == "d2" {
		allowed = map[string]bool{".rl2": true, ".sl2": true}
		sharewareExt = ".sl2"
	}
	var files []*File
	shareware := true
	seen := map[string]bool{}
	for _, declared := range levelNames {
		if !validLevelFileName(declared) {
			return nil, false, fmt.Errorf("declared level name %q is not a safe engine filename", declared)
		}
		lower := strings.ToLower(declared)
		if seen[lower] {
			continue
		}
		seen[lower] = true
		entry, ok := names[lower]
		if !ok || entry.IsDir() {
			return nil, false, fmt.Errorf("declared level %s is missing beside the mission", declared)
		}
		ext := strings.ToLower(filepath.Ext(declared))
		if !allowed[ext] {
			return nil, false, fmt.Errorf("declared level %s has an unsupported extension", declared)
		}
		f, data, err := scanBinary(root, entry.Name(), maxSize)
		if err != nil {
			return nil, false, fmt.Errorf("level %s: %w", declared, err)
		}
		if !validLevelHeader(data) {
			return nil, false, fmt.Errorf("declared level %s is not a valid level file", declared)
		}
		if ext != sharewareExt || !sharewareLevelHeader(data, game) {
			shareware = false
		}
		f.URL = fileURL(slug, entry.Name())
		files = append(files, f)
	}
	return files, shareware && len(files) == levels, nil
}

// validLevelFileName reports whether the engine can store name in d_fname and
// whether the catalog can serve it safely: at most 12 printable characters,
// no path separators and no platform-reserved punctuation.
func validLevelFileName(name string) bool {
	if len(name) == 0 || len(name) > 12 || name == "." || name == ".." || filepath.Base(name) != name {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		if c < 0x21 || c > 0x7e {
			return false
		}
		switch c {
		case '"', '*', '/', ':', '<', '>', '?', '\\', '|':
			return false
		}
	}
	return true
}

// Descriptors name each regular level explicitly. The engine stores level
// names in d_fname (12 bytes plus NUL), and the level file must be present in
// the mission HOG under that name.
func validDeclaredLevels(levelNames []string, hogEntries []hogEntry, levels int) bool {
	if levels < 1 || len(levelNames) != levels {
		return false
	}
	entries := make(map[string][]byte, len(hogEntries))
	for _, entry := range hogEntries {
		if len(entry.name) > 12 {
			continue
		}
		entries[strings.ToLower(entry.name)] = entry.data
	}
	for _, name := range levelNames {
		if !validLevelFileName(name) {
			return false
		}
		data, ok := entries[strings.ToLower(name)]
		if !ok || !validLevelHeader(data) {
			return false
		}
	}
	return true
}

// hogHasSharewareLevels checks the HOG directory for one supported regular
// level file per descriptor level. The dedicated engine performs full level
// header/data validation before loading it.
func hogHasSharewareLevels(levelNames []string, hogEntries []hogEntry, game string, levels int) bool {
	if len(levelNames) != levels {
		return false
	}
	ext := ".sdl"
	if game == "d2" {
		ext = ".sl2"
	}
	entries := make(map[string][]byte, len(hogEntries))
	for _, name := range hogEntries {
		entries[strings.ToLower(name.name)] = name.data
	}
	for _, name := range levelNames {
		if strings.ToLower(filepath.Ext(name)) != ext {
			return false
		}
		data, ok := entries[strings.ToLower(name)]
		if !ok || !sharewareLevelHeader(data, game) {
			return false
		}
	}
	return true
}

// sharewareLevelHeader mirrors the dedicated engine's shareware checks for
// PC data: LVLP signature, bounded mine/game offsets, version, and palette.
func sharewareLevelHeader(data []byte, game string) bool {
	if !validLevelHeader(data) {
		return false
	}
	version := binary.LittleEndian.Uint32(data[4:8])
	if game == "d1" {
		return version == 1
	}
	if version != 5 {
		return false
	}
	// D2 shareware levels use the GROUPA palette supplied by d2demo.pig. The
	// engine reads the name as a PHYSFSX_fgets record and requires the read to
	// finish before the mine data begins.
	palette, consumed, ok := engineRecord(data[16:])
	mine := binary.LittleEndian.Uint32(data[8:12])
	return ok && uint64(16+consumed) <= uint64(mine) && strings.EqualFold(string(palette), "groupa.256")
}

// validLevelHeader performs the checks the dedicated server applies to every
// regular level before it is offered: a PLVL header in a file longer than 20
// bytes, with the mine and game offsets inside the file. This also rejects
// empty or truncated HOG entries for retail missions.
func validLevelHeader(data []byte) bool {
	if len(data) <= 20 || binary.LittleEndian.Uint32(data[0:4]) != 0x504c564c {
		return false
	}
	version := binary.LittleEndian.Uint32(data[4:8])
	mine := binary.LittleEndian.Uint32(data[8:12])
	gameOffset := binary.LittleEndian.Uint32(data[12:16])
	return version >= 1 && version <= 8 && mine >= 16 && gameOffset > mine && uint64(gameOffset) < uint64(len(data))
}

func fileURL(slug, name string) string { return "/api/missions/" + slug + "/files/" + name }

// descriptor is what a .msn/.mn2 text file contributes to the catalog.
type descriptor struct {
	title       string
	firstLine   string // the first record, which must be the name line
	levels      int    // 0 when absent, invalid or overridden to zero
	levelNames  []string
	anarchyOnly bool
	hogEntries  []hogEntry
}

type hogEntry struct {
	name string
	data []byte
}

// scanFile validates and hashes one regular file below root.  If magic is
// non-empty the file must begin with it.  The descriptor is read from a
// text file (magic empty): its "name = ..." and "num_levels = ..." lines.
func scanFile(root, name string, maxSize int64, magic string) (*File, descriptor, error) {
	path := filepath.Join(root, name)
	li, err := os.Lstat(path)
	if err != nil {
		return nil, descriptor{}, err
	}
	if !li.Mode().IsRegular() {
		return nil, descriptor{}, fmt.Errorf("not a regular file (symlink or special)")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, descriptor{}, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, descriptor{}, err
	}
	if !os.SameFile(li, fi) || !fi.Mode().IsRegular() {
		return nil, descriptor{}, fmt.Errorf("file changed during scan")
	}
	if fi.Size() > maxSize {
		return nil, descriptor{}, fmt.Errorf("file too large (%d > %d)", fi.Size(), maxSize)
	}
	if fi.Size() == 0 {
		return nil, descriptor{}, fmt.Errorf("empty file")
	}
	h := sha256.New()
	var info descriptor
	// Read at most maxSize+1 bytes so a growing file cannot exceed the cap.
	r := io.LimitReader(f, maxSize+1)
	var n int64
	if magic != "" {
		head := make([]byte, len(magic))
		if _, err := io.ReadFull(r, head); err != nil || string(head) != magic {
			return nil, descriptor{}, fmt.Errorf("bad %s magic", magic)
		}
		h.Write(head)
		data, err := io.ReadAll(r)
		if err != nil {
			return nil, descriptor{}, err
		}
		h.Write(data)
		n = int64(len(head) + len(data))
		info.hogEntries, err = parseHOGEntries(append(head, data...))
		if err != nil {
			return nil, descriptor{}, err
		}
	} else {
		data, err := io.ReadAll(r)
		if err != nil {
			return nil, descriptor{}, err
		}
		h.Write(data)
		n = int64(len(data))
		lines := engineLines(data)
		if len(lines) > 0 {
			info.firstLine = lines[0]
		}
		// next is the first record not yet consumed as a level name by an earlier
		// declaration: the engine reads those records as names, not directives.
		next := 0
		for i, line := range lines {
			if i < next {
				continue
			}
			if info.title == "" {
				info.title = parseTitle(line)
			}
			if i == 1 {
				info.anarchyOnly = isAnarchyTypeLine(line)
			}
			if count, declared := parseLevelDirective(line); declared {
				// The engine accepts a later valid declaration as an override.
				// Its level names immediately follow that declaration, so keep
				// the matching list together with the count. A blank or indented
				// record names no level, which ends the list.
				levelNames := make([]string, 0, count)
				read := 0
				for read < count && i+read+1 < len(lines) {
					// d_fname copies up to the first white space; comments on a
					// level line therefore do not become part of the engine filename.
					name := lines[i+read+1]
					read++
					if end := strings.IndexAny(name, cSpace); end >= 0 {
						name = name[:end]
					}
					if name == "" || strings.ContainsAny(name, "/\\") || filepath.Base(name) != name {
						break
					}
					levelNames = append(levelNames, name)
				}
				info.levels = count
				info.levelNames = levelNames
				next = i + 1 + read
			}
		}
	}
	if n > maxSize || n != fi.Size() {
		return nil, descriptor{}, fmt.Errorf("file size changed during scan")
	}
	return &File{Name: name, Size: fi.Size(), SHA256: hex.EncodeToString(h.Sum(nil)), path: path, modTime: fi.ModTime()}, info, nil
}

// scanBinary validates and hashes one loose level file.  It returns the file
// and its contents, so the caller can apply the engine's level-header checks.
func scanBinary(root, name string, maxSize int64) (*File, []byte, error) {
	path := filepath.Join(root, name)
	li, err := os.Lstat(path)
	if err != nil {
		return nil, nil, err
	}
	if !li.Mode().IsRegular() {
		return nil, nil, fmt.Errorf("not a regular file (symlink or special)")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	if !os.SameFile(li, fi) || !fi.Mode().IsRegular() {
		return nil, nil, fmt.Errorf("file changed during scan")
	}
	if fi.Size() > maxSize {
		return nil, nil, fmt.Errorf("file too large (%d > %d)", fi.Size(), maxSize)
	}
	if fi.Size() == 0 {
		return nil, nil, fmt.Errorf("empty file")
	}
	data, err := io.ReadAll(io.LimitReader(f, maxSize+1))
	if err != nil {
		return nil, nil, err
	}
	if int64(len(data)) > maxSize || int64(len(data)) != fi.Size() {
		return nil, nil, fmt.Errorf("file size changed during scan")
	}
	sum := sha256.Sum256(data)
	return &File{Name: name, Size: fi.Size(), SHA256: hex.EncodeToString(sum[:]), path: path, modTime: fi.ModTime()}, data, nil
}

func parseHOGEntries(b []byte) ([]hogEntry, error) {
	var entries []hogEntry
	for at := 3; at < len(b); {
		if at+17 > len(b) {
			return nil, fmt.Errorf("truncated HOG directory")
		}
		rawName := b[at : at+13]
		if nul := bytes.IndexByte(rawName, 0); nul >= 0 {
			rawName = rawName[:nul]
		}
		name := string(rawName)
		size := binary.LittleEndian.Uint32(b[at+13 : at+17])
		at += 17
		remaining := uint64(len(b) - at)
		if uint64(size) > remaining {
			return nil, fmt.Errorf("truncated HOG entry")
		}
		end := at + int(size) // safe after the remaining-length comparison
		entries = append(entries, hogEntry{name: name, data: b[at:end]})
		at = end
	}
	return entries, nil
}

func parseTitle(line string) string {
	k, v, ok := strings.Cut(line, "=")
	if !ok || strings.ToLower(strings.TrimSpace(k)) != "name" {
		return ""
	}
	var b strings.Builder
	for _, r := range strings.TrimSpace(v) {
		if r >= 0x20 && r < 0x7f && b.Len() < 64 {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// parseLevelCount reads a "num_levels = N" line.  It returns 0 for any other
// line and for a count outside the engine's 1..maxLevelsPerMission.
func parseLevelCount(line string) int {
	n, _ := parseLevelDirective(line)
	return n
}

// parseLevelDirective reports a num_levels directive the way the engine's
// mission loader reads one. The key must start the record (a case-insensitive
// prefix; leading white space disqualifies it). The value follows the first
// '='. It is a decimal count that may carry a sign, followed only by white
// space or a ';' comment. A value that is only a comment is a zero count.
// Every accepted declaration replaces the previous one, so a final zero makes
// the mission unusable. The result is (count, true) for an accepted directive
// and (0, false) for a line the engine ignores.
func parseLevelDirective(line string) (int, bool) {
	if !hasPrefixFold(line, "num_levels") {
		return 0, false
	}
	_, v, ok := strings.Cut(line, "=")
	if !ok {
		return 0, false
	}
	v = strings.TrimLeft(v, cSpace)
	if v == "" {
		return 0, false
	}
	// strtoul() accepts an optional sign before the digits. Without digits it
	// converts nothing, and the engine then reads the value's first character.
	s := v
	negative := s[0] == '-'
	if s[0] == '+' || s[0] == '-' {
		s = s[1:]
	}
	digits := s[:len(s)-len(strings.TrimLeft(s, "0123456789"))]
	if digits == "" {
		return 0, v[0] == ';'
	}
	if rest := strings.TrimLeft(s[len(digits):], cSpace); rest != "" && rest[0] != ';' {
		return 0, false
	}
	// Atoi fails on overflow, which strtoul reports as an out-of-range value.
	n, err := strconv.Atoi(digits)
	if err != nil || n > maxLevelsPerMission {
		return 0, false
	}
	// A negative value wraps to a huge unsigned number, except -0.
	if negative && n != 0 {
		return 0, false
	}
	return n, true
}

// engineRecord returns the first record of b as the engine's PHYSFSX_fgets
// reads it, and how many bytes that consumed. LF, NUL and CR end a record, and
// a CR directly followed by LF is one terminator. ok is false when no
// terminator is present.
func engineRecord(b []byte) (record []byte, consumed int, ok bool) {
	i := bytes.IndexAny(b, "\r\n\x00")
	if i < 0 {
		return nil, 0, false
	}
	consumed = i + 1
	if b[i] == '\r' && consumed < len(b) && b[consumed] == '\n' {
		consumed++
	}
	return b[:i], consumed, true
}

// engineLines splits a descriptor into the records the engine would read, in
// order. A final record without a terminator is included.
func engineLines(data []byte) []string {
	var lines []string
	for len(data) > 0 {
		record, consumed, ok := engineRecord(data)
		if !ok {
			return append(lines, string(data))
		}
		lines = append(lines, string(record))
		data = data[consumed:]
	}
	return lines
}

// hasPrefixFold reports whether s starts with prefix, ignoring ASCII case, as
// the engine's istok() does.
func hasPrefixFold(s, prefix string) bool {
	return len(s) >= len(prefix) && strings.EqualFold(s[:len(prefix)], prefix)
}

// engineNameLine reports whether the engine accepts line as the descriptor's
// first record: a name directive with a value after '='. Only .mn2 missions
// may also use the extended xname, zname and !name keys.
func engineNameLine(line string, mn2 bool) bool {
	keys := []string{"name"}
	if mn2 {
		keys = append(keys, "xname", "zname", "!name")
	}
	for _, key := range keys {
		if hasPrefixFold(line, key) {
			_, v, ok := strings.Cut(line, "=")
			return ok && strings.TrimLeft(v, cSpace) != ""
		}
	}
	return false
}

// isAnarchyTypeLine reports whether a descriptor's second record is the
// "type = anarchy" directive that makes a mission Anarchy-only.
func isAnarchyTypeLine(line string) bool {
	if !hasPrefixFold(line, "type") {
		return false
	}
	_, v, ok := strings.Cut(line, "=")
	return ok && hasPrefixFold(strings.TrimLeft(v, cSpace), "anarchy")
}

// List returns all missions sorted by slug.
func (c *Catalog) List() []*Mission { return c.order }

// Get returns a mission by slug.
func (c *Catalog) Get(slug string) (*Mission, bool) {
	if !ValidSlug(slug) {
		return nil, false
	}
	m, ok := c.missions[slug]
	return m, ok
}

// Register mounts the catalog API on mux.
func (c *Catalog) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/missions", c.handleList)
	mux.HandleFunc("GET /api/missions/{slug}/manifest.json", c.handleManifest)
	mux.HandleFunc("GET /api/missions/{slug}/files/{filename}", c.handleFile)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

type listEntry struct {
	Slug                string   `json:"slug"`
	Title               string   `json:"title"`
	Game                string   `json:"game"`
	Pack                string   `json:"pack"`
	Packs               []string `json:"packs"`
	LevelCount          int      `json:"level_count"`
	SharewareCompatible bool     `json:"shareware_compatible,omitempty"`
	AnarchyOnly         bool     `json:"anarchy_only,omitempty"`
	SHA256              string   `json:"sha256"`
	Size                int64    `json:"size"`
	ManifestURL         string   `json:"manifest_url"`
}

func (c *Catalog) handleList(w http.ResponseWriter, r *http.Request) {
	out := make([]listEntry, 0, len(c.order))
	for _, m := range c.order {
		out = append(out, listEntry{Slug: m.Slug, Title: m.Title, Game: m.Game, Pack: m.Pack, Packs: []string{m.Pack},
			LevelCount: m.LevelCount, SharewareCompatible: m.SharewareCompatible, AnarchyOnly: m.AnarchyOnly,
			SHA256: m.SHA256, Size: m.Size, ManifestURL: "/api/missions/" + m.Slug + "/manifest.json"})
	}
	w.Header().Set("Cache-Control", "no-cache")
	writeJSON(w, http.StatusOK, map[string]any{"missions": out})
}

func (c *Catalog) handleManifest(w http.ResponseWriter, r *http.Request) {
	m, ok := c.Get(r.PathValue("slug"))
	if !ok {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("ETag", `"`+m.SHA256+`"`)
	w.Header().Set("Cache-Control", "no-cache")
	writeJSON(w, http.StatusOK, m)
}

func (c *Catalog) handleFile(w http.ResponseWriter, r *http.Request) {
	m, ok := c.Get(r.PathValue("slug"))
	if !ok {
		http.NotFound(w, r)
		return
	}
	var file *File
	for i := range m.Files {
		if m.Files[i].Name == r.PathValue("filename") {
			file = &m.Files[i]
			break
		}
	}
	if file == nil {
		http.NotFound(w, r)
		return
	}
	// Re-check at serve time that the file is still the one that was hashed.
	li, err := os.Lstat(file.path)
	if err != nil || !li.Mode().IsRegular() || li.Size() != file.Size || !li.ModTime().Equal(file.modTime) {
		http.Error(w, "file changed on disk", http.StatusConflict)
		return
	}
	f, err := os.Open(file.path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	if fi, err := f.Stat(); err != nil || !os.SameFile(li, fi) {
		http.Error(w, "file changed on disk", http.StatusConflict)
		return
	}
	h := w.Header()
	h.Set("ETag", `"`+file.SHA256+`"`)
	h.Set("Cache-Control", "public, max-age=86400")
	h.Set("Content-Type", "application/octet-stream")
	if disposition := mime.FormatMediaType("attachment", map[string]string{"filename": file.Name}); disposition != "" {
		h.Set("Content-Disposition", disposition)
	}
	h.Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, file.Name, file.modTime, f)
}
