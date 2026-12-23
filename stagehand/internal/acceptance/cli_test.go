//go:build integration

package acceptance

import (
	"runtime"
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
)

func TestCharmedCLI(t *testing.T) {
	f := newFixture(t)
	f.env["TERM"] = "xterm-256color"
	f.env["COLORTERM"] = "truecolor"
	delete(f.env, "NO_COLOR")
	path := f.env["WORKTREE_CONFIG"]
	before := f.read(path)

	for _, tc := range []struct{ name, args, want string }{
		{"root", "--help", "Worktrees"},
		{"config-help", "config --help", "--archive-cleanup"},
		{"config", "config", "off (default)"},
		{"prune", "prune --help", "--accept-recent"},
	} {
		cmd := `stty cols 64 rows 40 && exec "$WORKTREE_BINARY" ` + tc.args
		r := cleanupTerminal(f, f.repo, tc.name, cmd)
		lifecycleCheck(t, r.code == 0 && strings.Contains(r.stdout, "38;2;") && strings.Contains(ansi.Strip(r.stdout), tc.want), "missing terminal presentation: %v", r)

		for line := range strings.SplitSeq(r.stdout, "\n") {
			lifecycleCheck(t, ansi.StringWidth(strings.TrimSuffix(line, "\r")) <= 64, "overflow in %s: %q", tc.name, line)
		}

		plain := cleanupTerminal(f, f.repo, tc.name+"-plain", "export NO_COLOR=; "+cmd)
		lifecycleCheck(t, plain.code == 0 && !strings.Contains(plain.stdout, "\x1b") && strings.Contains(plain.stdout, tc.want), "NO_COLOR ignored: %v", plain)

		piped := f.run(append([]string{f.binary}, strings.Fields(tc.args)...)...)
		lifecycleCheck(t, !strings.Contains(piped.stdout, "\x1b") && strings.Contains(piped.stdout, tc.want), "piped output changed: %v", piped)
	}

	data := cleanupTerminal(f, f.repo, "json", `exec "$WORKTREE_BINARY" config --json`)
	// macOS script echoes EOF and two backspaces when its stdin is closed.
	// Remove only that prefix so any styling from Stagehand still fails JSON decoding.
	if runtime.GOOS == "darwin" {
		data.stdout = strings.TrimPrefix(data.stdout, "^D\b\b")
	}

	lifecycleCheck(t, data.code == 0 && lifecycleJSON(t, data.stdout)["command"] == "config", "terminal JSON invalid: %v", data)

	f.env["TERM"] = "dumb"
	dumb := cleanupTerminal(f, f.repo, "dumb", `exec "$WORKTREE_BINARY" config`)
	lifecycleCheck(t, dumb.code == 0 && !strings.Contains(dumb.stdout, "\x1b"), "dumb terminal received escapes: %v", dumb)
	lifecycleCheck(t, f.read(path) == before, "help or inspection changed settings")
}

func TestCommandBoundaries(t *testing.T) {
	f := newFixture(t)
	path := f.env["WORKTREE_CONFIG"]
	before := f.read(path)

	empty := f.execute(f.repo, f.binary, "", "prune", "--help")
	lifecycleCheck(t, empty.code == 2 && empty.stdout == "", "empty command reached prune: %v", empty.code)

	rejected := f.execute(f.repo, f.binary, "--archive-cleanup", "on", "config")
	lifecycleCheck(t, rejected.code == 2 && f.read(path) == before, "misplaced flags reached config: %v", rejected)
	f.run(f.binary, "--help", "config", "--archive-cleanup", "on")
	lifecycleCheck(t, f.read(path) == before, "help changed settings")

	failed := f.fail(f.binary, "config", "--archive-cleanup", "invalid", "--json=true")
	lifecycleCheck(t, failed.code == 2 && lifecycleJSON(t, failed.stdout)["error"] != nil, "missing JSON error: %v", failed)

	invalid := f.fail(f.binary, "config", "--json=false", "--grace-period", "-2d")
	lifecycleCheck(t, invalid.code == 2 && invalid.stdout == "", "unexpected JSON error: %v", invalid)

	delete(f.env, "WORKTREE_CONFIG")
	f.env["XDG_CONFIG_HOME"] = f.root + "/" + strings.Repeat("s", 100)
	piped := f.run(f.binary, "config")
	lifecycleCheck(t, strings.Contains(piped.stdout, f.env["XDG_CONFIG_HOME"]+"/stagehand/config.json"), "wrapped redirected path: %q", piped.stdout)
}
