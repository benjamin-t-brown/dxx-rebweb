package main

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/dxx-rebirth/dxx-gateway/internal/admin"
	"github.com/dxx-rebirth/dxx-gateway/internal/registry"
)

func adminTestConfig(t *testing.T, listen string) fileConfig {
	t.Helper()
	hash, err := admin.HashPassword("pw", admin.PasswordParams{MemoryKiB: 1024, Time: 1, Threads: 1})
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("TEST_ADMIN_HASH", hash)
	return fileConfig{
		MissionsDir: t.TempDir(),
		Admin:       &adminConfig{Enabled: true, Listen: listen, PasswordHashEnv: "TEST_ADMIN_HASH"},
		Servers:     []registry.ServerConfig{{ID: "d2-1", RPC: "127.0.0.1:1"}},
	}
}

func status(h http.Handler, path string) int {
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	return w.Code
}

func TestAdminMountedOnPublicListener(t *testing.T) {
	a, err := buildApp(adminTestConfig(t, ""))
	if err != nil {
		t.Fatal(err)
	}
	if a.admin != nil {
		t.Fatal("no separate admin handler expected")
	}
	if got := status(a.public, "/admin/"); got != 200 {
		t.Fatalf("/admin/: %d", got)
	}
	if got := status(a.public, "/admin/api/servers"); got != 401 {
		t.Fatalf("/admin/api/servers unauthenticated: %d", got)
	}
}

func TestAdminSeparateListenerIsNotPublic(t *testing.T) {
	a, err := buildApp(adminTestConfig(t, "127.0.0.1:0"))
	if err != nil {
		t.Fatal(err)
	}
	if got := status(a.public, "/admin/"); got != 404 {
		t.Fatalf("public listener must not serve /admin/: %d", got)
	}
	if got := status(a.admin, "/admin/"); got != 200 {
		t.Fatalf("admin listener: %d", got)
	}
}

func TestAdminDisabledOrMisconfigured(t *testing.T) {
	cfg := adminTestConfig(t, "")
	cfg.Admin.Enabled = false
	a, err := buildApp(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if got := status(a.public, "/admin/"); got != 404 {
		t.Fatalf("disabled admin served: %d", got)
	}
	cfg = adminTestConfig(t, "")
	cfg.Admin.PasswordHashEnv = "TEST_ADMIN_UNSET"
	if _, err := buildApp(cfg); err == nil {
		t.Fatal("enabled admin without a secret must fail")
	}
}
