package server

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func fixture(game, title string) payload {
	name := "level.rdl"
	if game == "d2" {
		name = "level.rl2"
	}
	hog := make([]byte, 3+17+4)
	copy(hog, "DHF")
	copy(hog[3:16], name)
	binary.LittleEndian.PutUint32(hog[16:20], 4)
	copy(hog[20:], "LVLP")
	return payload{
		Game: game, HOG: hog,
		Descriptor: fmt.Sprintf("name = %s\ntype = anarchy\nnum_levels = 1\n%s\n", title, name),
	}
}

func config(t *testing.T) Config {
	root := t.TempDir()
	return Config{MapsDir: filepath.Join(root, "maps"), MissionsDir: filepath.Join(root, "missions")}
}

func request(h http.Handler, verb, path string, value any) *httptest.ResponseRecorder {
	var body []byte
	if value != nil {
		body, _ = json.Marshal(value)
	}
	r := httptest.NewRequest(verb, "http://127.0.0.1"+path, bytes.NewReader(body))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func expect(t *testing.T, got *httptest.ResponseRecorder, status int) {
	t.Helper()
	if got.Code != status {
		t.Fatalf("want status %d, got %d: %s", status, got.Code, got.Body)
	}
}

func TestMapLifecycle(t *testing.T) {
	cfg := config(t)
	h := New(cfg)
	const path = "/api/maps/editor_test"
	list := func() []metadata {
		t.Helper()
		w := request(h, "GET", "/api/maps", nil)
		expect(t, w, 200)
		var maps []metadata
		if err := json.Unmarshal(w.Body.Bytes(), &maps); err != nil {
			t.Fatal(err)
		}
		return maps
	}
	if got := list(); len(got) != 0 {
		t.Fatalf("expected empty list: %v", got)
	}
	expect(t, request(h, "GET", path, nil), 404)
	expect(t, request(h, "DELETE", path, nil), 404)
	expect(t, request(h, "POST", path+"/publish", nil), 404)

	for _, game := range []string{"d1", "d2"} {
		data := fixture(game, "Test Mine "+game)
		expect(t, request(h, "PUT", path, data), 204)
		maps := list()
		if len(maps) != 1 || maps[0].Slug != "editor_test" || maps[0].Title != "Test Mine "+game ||
			maps[0].Game != game || maps[0].Modified.IsZero() || maps[0].Published {
			t.Fatalf("unexpected metadata: %+v", maps)
		}

		w := request(h, "GET", path+"?bundle", nil)
		expect(t, w, 200)
		var loaded struct {
			payload
			HOGURL string
		}
		if err := json.Unmarshal(w.Body.Bytes(), &loaded); err != nil || loaded.Descriptor != data.Descriptor ||
			loaded.Game != game || !bytes.Equal(loaded.HOG, data.HOG) || loaded.HOGURL != path+"?hog" {
			t.Fatalf("unexpected bundle: %+v (%v)", loaded, err)
		}
		w = request(h, "GET", loaded.HOGURL, nil)
		expect(t, w, 200)
		if !bytes.Equal(w.Body.Bytes(), data.HOG) || w.Header().Get("Content-Type") != "application/octet-stream" {
			t.Fatal("binary HOG download did not match")
		}

		expect(t, request(h, "POST", path+"/publish", nil), 204)
		if !list()[0].Published {
			t.Fatal("published map was not marked")
		}
		for _, dir := range []string{cfg.MapsDir, cfg.MissionsDir} {
			for suffix, want := range map[string][]byte{".hog": data.HOG, extension(game): []byte(data.Descriptor)} {
				got, err := os.ReadFile(filepath.Join(dir, "editor_test"+suffix))
				if err != nil || !bytes.Equal(got, want) {
					t.Fatalf("incorrect %s in %s: %v", suffix, dir, err)
				}
			}
			entries, err := os.ReadDir(dir)
			if err != nil || len(entries) != 2 {
				t.Fatalf("expected one complete format in %s: %v %v", dir, entries, err)
			}
		}
	}

	expect(t, request(h, "DELETE", path, nil), 204)
	expect(t, request(h, "GET", path+"?hog", nil), 404)
	if len(list()) != 0 {
		t.Fatal("deleted map still listed")
	}
	if _, err := os.Stat(filepath.Join(cfg.MissionsDir, "editor_test.mn2")); err != nil {
		t.Fatal("deleting local map affected the published mission:", err)
	}
}

func TestPlaytestStaging(t *testing.T) {
	h := New(config(t))
	const stage = "/api/playtest/stage"
	const staged = "/api/playtest/staged/"
	stageBundle := func(bundle stagedBundle) string {
		t.Helper()
		w := request(h, "POST", stage, bundle)
		expect(t, w, 200)
		var result struct{ ID string }
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || !stageIDPattern.MatchString(result.ID) {
			t.Fatalf("invalid staging response %q: %v", w.Body, err)
		}
		return result.ID
	}
	expect(t, request(h, "GET", stage, nil), 405)
	expect(t, request(h, "GET", staged+"missing", nil), 404)
	expect(t, request(h, "POST", staged+"missing", nil), 405)
	ids := make(map[string]bool)
	var oldest string
	for i := 0; i <= stageLimit; i++ {
		game := "d1"
		if i%2 == 0 {
			game = "d2"
		}
		bundle := stagedBundle{fixture(game, "Unsaved "+game), "editorpt.hog", "editorpt" + extension(game)}
		id := stageBundle(bundle)
		if ids[id] {
			t.Fatalf("reused staging ID %s", id)
		}
		ids[id] = true
		if i == 0 {
			oldest = id
		}
		w := request(h, "GET", staged+id, nil)
		expect(t, w, 200)
		var got stagedBundle
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.HOGName != bundle.HOGName ||
			got.DescriptorName != bundle.DescriptorName || got.Game != game ||
			got.Descriptor != bundle.Descriptor || !bytes.Equal(got.HOG, bundle.HOG) {
			t.Fatalf("unexpected staged bundle: %+v (%v)", got, err)
		}
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("staged bundles must not be cached")
		}
	}
	expect(t, request(h, "GET", staged+oldest, nil), 404)

	for _, bundle := range []stagedBundle{
		{fixture("d1", "Unsafe"), "../editorpt.hog", "editorpt.msn"},
		{fixture("d2", "Wrong extension"), "editorpt.hog", "editorpt.msn"},
		{fixture("d2", "Unsafe"), "editorpt.hog", `..\editorpt.mn2`},
		{payload{Game: "d3"}, "editorpt.hog", "editorpt.mn2"},
		{payload{Game: "d2", HOG: []byte("invalid")}, "editorpt.hog", "editorpt.mn2"},
	} {
		expect(t, request(h, "POST", stage, bundle), 400)
	}
}

func TestValidationAndLoopback(t *testing.T) {
	cfg := config(t)
	h := New(cfg)
	for _, addr := range []string{"127.0.0.1:8081", "127.0.0.1:0", "[::1]:8081"} {
		if !LoopbackAddress(addr) {
			t.Errorf("rejected %s", addr)
		}
	}
	for _, addr := range []string{":8081", "0.0.0.0:8081", "[::]:8081", "localhost:8081", "192.168.0.1:8081", "127.0.0.1:http"} {
		if LoopbackAddress(addr) {
			t.Errorf("allowed %s", addr)
		}
	}

	for _, path := range []string{"/api/maps/..", "/api/maps/../x", "/api/maps/%2e%2e%2fx",
		"/api/maps/abc%5cdef", "/api/maps/UpperCase", "/api/maps/a.b", "/api/maps/a/",
		"/api/maps/abcdefghijklmnopqrstuvwxyz_123456", "/api/maps/%61", "/api/maps/x/publish/other"} {
		expect(t, request(h, "PUT", path, fixture("d2", "Test")), 400)
	}
	expect(t, request(h, "POST", "/api/maps", nil), 405)
	expect(t, request(h, "GET", "/api/maps/valid/publish", nil), 405)
	expect(t, request(h, "PUT", "/api/maps/valid", fixture("d3", "Test")), 400)
	data := fixture("d1", "Test")
	data.HOG = data.HOG[:len(data.HOG)-1]
	expect(t, request(h, "PUT", "/api/maps/valid", data), 400)
	data = fixture("d1", "Test")
	data.Descriptor = "name = Broken\nnum_levels = 1\nmissing.rdl\n"
	expect(t, request(h, "PUT", "/api/maps/valid", data), 400)

	for _, target := range []string{"http://evil.test/api/maps", "http://127.0.0.1/api/maps"} {
		r := httptest.NewRequest("GET", target, nil)
		r.Header.Set("Origin", "http://evil.test")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		expect(t, w, 403)
	}
	if _, err := os.Stat(cfg.MapsDir); !os.IsNotExist(err) {
		t.Fatalf("invalid uploads touched the maps directory: %v", err)
	}
}

func TestFailedSaveKeepsPreviousFiles(t *testing.T) {
	cfg := config(t)
	h := New(cfg)
	const path = "/api/maps/test"
	data := fixture("d1", "Original")
	expect(t, request(h, "PUT", path, data), 204)

	descriptor := filepath.Join(cfg.MapsDir, "test.mn2")
	if err := os.Mkdir(descriptor, 0o755); err != nil {
		t.Fatal(err)
	}
	expect(t, request(h, "PUT", path, fixture("d2", "Replacement")), 500)
	if err := os.Remove(descriptor); err != nil {
		t.Fatal(err)
	}
	w := request(h, "GET", path+"?hog", nil)
	expect(t, w, 200)
	if !bytes.Equal(w.Body.Bytes(), data.HOG) {
		t.Fatal("previous HOG was changed")
	}
	entries, err := os.ReadDir(cfg.MapsDir)
	if err != nil || len(entries) != 2 {
		t.Fatalf("save left temporary files: %v %v", entries, err)
	}
}

func TestConcurrentSaveAndRead(t *testing.T) {
	h := New(config(t))
	const path = "/api/maps/test"
	expect(t, request(h, "PUT", path, fixture("d1", "A")), 204)
	var group sync.WaitGroup
	for _, game := range []string{"d1", "d2"} {
		group.Go(func() {
			for range 8 {
				w := request(h, "PUT", path, fixture(game, game))
				if w.Code != 204 {
					t.Errorf("PUT: %d %s", w.Code, w.Body)
				}
			}
		})
	}
	group.Go(func() {
		for range 16 {
			w := request(h, "GET", path+"?bundle", nil)
			var data payload
			if err := json.Unmarshal(w.Body.Bytes(), &data); w.Code != 200 || err != nil || validate(data) != nil {
				t.Errorf("received inconsistent map: %d %s", w.Code, w.Body)
			}
		}
	})
	group.Wait()
}

func TestStaticRoutes(t *testing.T) {
	cfg := config(t)
	root := t.TempDir()
	cfg.WebDir = filepath.Join(root, "web")
	cfg.AssetsDir = filepath.Join(root, "play")
	cfg.WasmDir = filepath.Join(root, "wasm")
	cfg.SharewareDir = filepath.Join(root, "shareware")
	files := map[string]string{
		"/":                      filepath.Join(cfg.WebDir, "index.html"),
		"/play/map_parser.js":    filepath.Join(cfg.AssetsDir, "map_parser.js"),
		"/play/shareware.js":     filepath.Join(cfg.AssetsDir, "shareware.js"),
		"/play/zip.js":           filepath.Join(cfg.AssetsDir, "zip.js"),
		"/assets/fonts/test.ttf": filepath.Join(cfg.AssetsDir, "assets", "fonts", "test.ttf"),
		"/game/d1x.wasm":         filepath.Join(cfg.WasmDir, "d1x.wasm"),
		"/shareware/d2/data.hog": filepath.Join(cfg.SharewareDir, "d2", "data.hog"),
	}
	for route, path := range files {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(route), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	h := New(cfg)
	for route := range files {
		w := request(h, "GET", route, nil)
		expect(t, w, 200)
		if w.Body.String() != route {
			t.Errorf("served unexpected content at %s: %s", route, w.Body)
		}
	}
}

func TestPlaytestAssets(t *testing.T) {
	cfg := config(t)
	root := t.TempDir()
	cfg.WasmDir = filepath.Join(root, "wasm")
	cfg.SharewareDir = filepath.Join(root, "shareware")
	cfg.D2RetailDir = filepath.Join(root, "retail")
	write := func(dir, file string) {
		t.Helper()
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, file), []byte(file), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, game := range []string{"d1", "d2"} {
		engine := game + "x-rebirth"
		for _, suffix := range []string{".js", ".wasm"} {
			write(filepath.Join(cfg.WasmDir, engine), engine+suffix)
		}
		for _, name := range sharewareNames[game] {
			write(filepath.Join(cfg.SharewareDir, game), name)
		}
	}
	h := New(cfg)
	check := func(game, prefix string, names []string) {
		t.Helper()
		w := request(h, "GET", "/api/playtest/"+game, nil)
		expect(t, w, 200)
		var assets struct {
			Script string
			Data   map[string]string
		}
		if err := json.Unmarshal(w.Body.Bytes(), &assets); err != nil {
			t.Fatal(err)
		}
		engine := game + "x-rebirth"
		if assets.Script != "/game/"+engine+"/"+engine+".js" || len(assets.Data) != len(names) {
			t.Fatalf("unexpected assets: %+v", assets)
		}
		for _, name := range names {
			if assets.Data[name] != prefix+name {
				t.Errorf("unexpected path for %s: %s", name, assets.Data[name])
			}
			expect(t, request(h, "GET", assets.Data[name], nil), 200)
		}
	}
	check("d1", "/shareware/d1/", sharewareNames["d1"])
	check("d2", "/shareware/d2/", sharewareNames["d2"])
	names := retailNames["d2"][:9] // One of the two sound packs is sufficient.
	for _, name := range names {
		write(cfg.D2RetailDir, strings.ToUpper(name))
	}
	write(cfg.D2RetailDir, "private.txt")
	check("d2", "/retail/d2/", names)
	expect(t, request(h, "GET", "/retail/d2/private.txt", nil), 404)
	expect(t, request(h, "GET", "/api/playtest/d3", nil), 404)
	expect(t, request(h, "POST", "/api/playtest/d1", nil), 405)
	if err := os.Remove(filepath.Join(cfg.WasmDir, "d1x-rebirth", "d1x-rebirth.wasm")); err != nil {
		t.Fatal(err)
	}
	expect(t, request(h, "GET", "/api/playtest/d1", nil), 503)
}
