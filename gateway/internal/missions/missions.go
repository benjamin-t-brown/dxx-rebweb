// Package missions builds a validated, hashed catalog of multiplayer missions
// and serves it read-only.
//
// Only files that passed validation at scan time are ever served, and they are
// found by exact lookup in the catalog.  A request path is never joined to a
// directory, so path traversal is not expressible.
package missions

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	// DefaultMaxFileSize caps any single served file.
	DefaultMaxFileSize int64 = 64 << 20
	// MaxDescriptorSize caps the .msn/.mn2 text file.
	MaxDescriptorSize int64 = 64 << 10
	hogMagic                = "DHF"
)

// slugRe is the strict mission slug: lowercase, digits, '_' and '-'.
var slugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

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

// Mission is a validated .msn/.mn2 + .hog pair.
type Mission struct {
	Slug  string `json:"slug"`
	Title string `json:"title"`
	// Game is "d1" for .msn missions and "d2" for .mn2 missions.
	Game string `json:"game"`
	// SHA256 identifies the mission data (the .hog hash).
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
	Files  []File `json:"files"`
}

// Skipped records a candidate file that was rejected during scanning.
type Skipped struct {
	Name   string
	Reason string
}

// Options tunes scanning.
type Options struct {
	MaxFileSize int64
}

// Catalog is an immutable set of validated missions.
type Catalog struct {
	missions map[string]*Mission
	order    []*Mission
	Skipped  []Skipped
}

// Scan validates every mission in dir.  Rejected files are recorded in
// Catalog.Skipped rather than failing the scan.  Symlinks, subdirectories and
// non-regular files are never followed or served.
func Scan(dir string, opts Options) (*Catalog, error) {
	if opts.MaxFileSize <= 0 {
		opts.MaxFileSize = DefaultMaxFileSize
	}
	root, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	c := &Catalog{missions: map[string]*Mission{}}
	names := map[string]os.DirEntry{}
	for _, e := range entries {
		names[e.Name()] = e
	}
	skip := func(name, reason string) { c.Skipped = append(c.Skipped, Skipped{name, reason}) }

	for _, e := range entries {
		name := e.Name()
		ext := strings.ToLower(filepath.Ext(name))
		if ext != ".msn" && ext != ".mn2" {
			continue
		}
		base := strings.TrimSuffix(name, filepath.Ext(name))
		if name != strings.ToLower(name) || ext != filepath.Ext(name) || !ValidSlug(base) {
			skip(name, "invalid mission slug")
			continue
		}
		if _, dup := c.missions[base]; dup {
			skip(name, "duplicate slug")
			continue
		}
		hogName := base + ".hog"
		if _, ok := names[hogName]; !ok {
			skip(name, "missing .hog")
			continue
		}
		desc, title, err := scanFile(root, name, MaxDescriptorSize, "")
		if err != nil {
			skip(name, err.Error())
			continue
		}
		hog, _, err := scanFile(root, hogName, opts.MaxFileSize, hogMagic)
		if err != nil {
			skip(hogName, err.Error())
			continue
		}
		if title == "" {
			title = base
		}
		game := "d1"
		if ext == ".mn2" {
			game = "d2"
		}
		desc.URL = fileURL(base, name)
		hog.URL = fileURL(base, hogName)
		m := &Mission{Slug: base, Title: title, Game: game, SHA256: hog.SHA256, Size: desc.Size + hog.Size, Files: []File{*desc, *hog}}
		c.missions[base] = m
		c.order = append(c.order, m)
	}
	sort.Slice(c.order, func(i, j int) bool { return c.order[i].Slug < c.order[j].Slug })
	return c, nil
}

func fileURL(slug, name string) string { return "/api/missions/" + slug + "/files/" + name }

// scanFile validates and hashes one regular file below root.  If magic is
// non-empty the file must begin with it.  The returned title comes from a
// "name = ..." line (descriptor files only).
func scanFile(root, name string, maxSize int64, magic string) (*File, string, error) {
	path := filepath.Join(root, name)
	li, err := os.Lstat(path)
	if err != nil {
		return nil, "", err
	}
	if !li.Mode().IsRegular() {
		return nil, "", fmt.Errorf("not a regular file (symlink or special)")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, "", err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, "", err
	}
	if !os.SameFile(li, fi) || !fi.Mode().IsRegular() {
		return nil, "", fmt.Errorf("file changed during scan")
	}
	if fi.Size() > maxSize {
		return nil, "", fmt.Errorf("file too large (%d > %d)", fi.Size(), maxSize)
	}
	if fi.Size() == 0 {
		return nil, "", fmt.Errorf("empty file")
	}
	h := sha256.New()
	var title string
	// Read at most maxSize+1 bytes so a growing file cannot exceed the cap.
	r := io.LimitReader(f, maxSize+1)
	var n int64
	if magic != "" {
		head := make([]byte, len(magic))
		if _, err := io.ReadFull(r, head); err != nil || string(head) != magic {
			return nil, "", fmt.Errorf("bad %s magic", magic)
		}
		h.Write(head)
		n = int64(len(head))
		m, err := io.Copy(h, r)
		if err != nil {
			return nil, "", err
		}
		n += m
	} else {
		data, err := io.ReadAll(r)
		if err != nil {
			return nil, "", err
		}
		h.Write(data)
		n = int64(len(data))
		for _, line := range strings.Split(string(data), "\n") {
			if title = parseTitle(line); title != "" {
				break
			}
		}
	}
	if n > maxSize || n != fi.Size() {
		return nil, "", fmt.Errorf("file size changed during scan")
	}
	return &File{Name: name, Size: fi.Size(), SHA256: hex.EncodeToString(h.Sum(nil)), path: path, modTime: fi.ModTime()}, title, nil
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
	Slug        string `json:"slug"`
	Title       string `json:"title"`
	Game        string `json:"game"`
	SHA256      string `json:"sha256"`
	Size        int64  `json:"size"`
	ManifestURL string `json:"manifest_url"`
}

func (c *Catalog) handleList(w http.ResponseWriter, r *http.Request) {
	out := make([]listEntry, 0, len(c.order))
	for _, m := range c.order {
		out = append(out, listEntry{m.Slug, m.Title, m.Game, m.SHA256, m.Size, "/api/missions/" + m.Slug + "/manifest.json"})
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
	h.Set("Content-Disposition", `attachment; filename="`+file.Name+`"`)
	h.Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, file.Name, file.modTime, f)
}
