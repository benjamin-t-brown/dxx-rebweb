package web

import (
	"os/exec"
	"testing"
)

// TestDashboardRender runs the mocked-DOM Node test of the admin dashboard
// against the real dxx-dedicated JSON shapes (skipped when node is absent).
func TestDashboardRender(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}
	if out, err := exec.Command(node, "render_test.js").CombinedOutput(); err != nil {
		t.Fatalf("render_test.js: %v\n%s", err, out)
	}
}

// TestPlayShell runs the mocked-DOM / mocked-FS tests of the browser shell
// modules (mission downloader, shareware loader, server browser, vote overlay).
func TestPlayShell(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}
	for _, script := range []string{"play_test.js", "play_shell_test.js", "replay_test.js"} {
		if out, err := exec.Command(node, script).CombinedOutput(); err != nil {
			t.Fatalf("%s: %v\n%s", script, err, out)
		}
	}
}
