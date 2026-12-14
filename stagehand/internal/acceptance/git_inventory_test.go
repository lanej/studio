//go:build integration

package acceptance

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func nativeInventory(f *fixture, directory string) []any {
	f.t.Helper()

	var rows []any

	row := map[string]any{}

	for _, field := range strings.Split(f.gitAt(directory, "worktree", "list", "--porcelain", "-z"), "\x00") {
		if field == "" {
			if len(row) != 0 {
				rows = append(rows, row)
				row = map[string]any{}
			}

			continue
		}

		key, value, present := strings.Cut(field, " ")
		if present {
			row[key] = value
		} else {
			row[key] = true
		}
	}

	return rows
}

func TestGoGitDiscoveryAndInventoryParity(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)

	locked := filepath.Join(f.root, "locked checkout")
	f.git("worktree", "add", "-qb", "locked-tree", locked)
	f.git("worktree", "lock", "--reason", "keep this checkout", locked)

	missing := filepath.Join(f.root, "missing checkout")
	f.git("worktree", "add", "-qb", "missing-tree", missing)

	if err := os.RemoveAll(missing); err != nil {
		t.Fatal(err)
	}

	lockedMissing := filepath.Join(f.root, "locked missing")
	f.git("worktree", "add", "-qb", "locked-missing-tree", lockedMissing)
	f.git("worktree", "lock", lockedMissing)

	if err := os.RemoveAll(lockedMissing); err != nil {
		t.Fatal(err)
	}

	bare := filepath.Join(f.home, "src", "group", "bare.git")
	f.mkdir(filepath.Dir(bare))
	f.git("clone", "--bare", f.repo, bare)
	f.gitAt(bare, "worktree", "add", "--detach", filepath.Join(f.root, "bare-linked"), "HEAD")
	f.gitAt(bare, "config", "--unset", "core.bare")
	f.write(filepath.Join(bare, "bare-settings"), "[core]\n\tbare\n")
	f.gitAt(bare, "config", "--local", "include.path", "bare-settings")

	implicitBare := filepath.Join(filepath.Dir(bare), "implicit-bare.git")
	f.git("clone", "--bare", f.repo, implicitBare)
	f.gitAt(implicitBare, "config", "--unset", "core.bare")

	help := f.execute(f.repo, f.gitBinary, "worktree", "add", "-h")
	if strings.Contains(help.stdout+help.stderr, "--relative-paths") {
		relative := filepath.Join(f.root, "relative checkout")
		f.git("worktree", "add", "--relative-paths", "-qb", "relative-tree", relative)
		marker := filepath.Join(relative, ".git")
		policyRename(t, marker, filepath.Join(relative, "git-metadata"))
		policySymlink(t, "git-metadata", marker)
	}

	want := map[string][]any{
		f.repo:       nativeInventory(f, f.repo),
		bare:         nativeInventory(f, bare),
		implicitBare: nativeInventory(f, implicitBare),
	}
	wrappers := filepath.Join(f.root, "probe-tools")
	f.mkdir(wrappers)
	lifecycleExecutable(f, filepath.Join(wrappers, "git"), `#!/bin/sh
case " $* " in
  *" worktree list "*|*" --resolve-git-dir "*|*" --is-bare-repository "*) printf '%s\n' "$*" >> `+lifecycleQuote(filepath.Join(f.root, "forbidden-git-call"))+`; exit 78 ;;
esac
exec `+lifecycleQuote(f.gitBinary)+` "$@"
`)
	f.env["PATH"] = wrappers + string(filepath.ListSeparator) + f.env["PATH"]

	report := policyJSON(t, policyRun(f, f.repo, true, nil, "status", "--all").stdout)

	for _, directory := range []string{bare, implicitBare} {
		discovered := policyFindRepository(t, report, directory)
		if got := policyMap(t, discovered["inventory"])["worktrees"]; !reflect.DeepEqual(got, want[directory]) {
			t.Fatalf("inventory discovered for %s differs from Git\ngot:  %#v\nwant: %#v", directory, got, want[directory])
		}
	}

	for directory, expected := range want {
		got := policyJSON(t, policyRun(f, directory, true, nil, "refresh").stdout)
		if rows := got["worktrees"]; !reflect.DeepEqual(rows, expected) {
			t.Fatalf("inventory for %s differs from Git\ngot:  %#v\nwant: %#v", directory, rows, expected)
		}

		if count := policyNumber(t, got["linked_count"]); count != int64(len(expected)-1) {
			t.Fatalf("inventory count for %s = %d, want %d", directory, count, len(expected)-1)
		}
	}

	f.call("prune", f.repo)

	policyRequire(t, !f.exists(filepath.Join(f.root, "forbidden-git-call")), "discovery or inventory called a replaced Git command")
}

func TestGoGitDiscoveryRejectsIncompleteRepository(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)

	incomplete := filepath.Join(f.home, "src", "incomplete", ".git")
	f.write(filepath.Join(incomplete, "HEAD"), "ref: refs/heads/main\n")
	denied := policyRun(f, f.repo, false, nil, "status", "--all")
	policyRequire(t, strings.Contains(denied.stderr, incomplete) && strings.Contains(denied.stderr, "objects"), "expected incomplete metadata to fail closed: %+v", denied)
	policyRequire(t, !f.exists(filepath.Join(incomplete, "worktree-policy")), "discovery wrote inventory into an incomplete repository")
}

func TestGoGitInventoryRejectsUncountedSymlinkRegistration(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)

	linked := filepath.Join(f.root, "linked")
	f.git("worktree", "add", "-qb", "linked", linked)

	admin := f.gitAt(linked, "rev-parse", "--absolute-git-dir")
	moved := filepath.Join(f.repo, ".git", "moved-registration")
	policyRename(t, admin, moved)
	policySymlink(t, moved, admin)

	if count := len(nativeInventory(f, f.repo)); count != 2 {
		t.Fatalf("native Git reported %d entries, want the primary and symlinked registration", count)
	}

	denied := policyRun(f, f.repo, false, nil, "refresh")
	policyRequire(t, strings.Contains(denied.stderr, "symlinked Git worktree registration"), "expected unsupported inventory to fail closed: %+v", denied)
}

func TestGoGitDiscoveryRejectsUnreadableBareHEAD(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can read the permission-denied fixture")
	}

	f := newFixture(t)
	lifecycleInit(f)

	bare := filepath.Join(f.home, "src", "bare.git")
	f.mkdir(filepath.Dir(bare))
	f.git("clone", "--bare", f.repo, bare)

	head := filepath.Join(bare, "HEAD")

	policyChmod(t, head, 0)
	defer policyChmod(t, head, 0o644)

	denied := policyRun(f, f.repo, false, nil, "status", "--all")
	policyRequire(t, strings.Contains(denied.stderr, head) && strings.Contains(denied.stderr, "permission denied"), "expected unreadable bare HEAD to fail closed: %+v", denied)
	policyRequire(t, !f.exists(filepath.Join(bare, "worktree-policy")), "discovery wrote inventory with an unreadable bare HEAD")
}
