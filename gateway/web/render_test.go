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
