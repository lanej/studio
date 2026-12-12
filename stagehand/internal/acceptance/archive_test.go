//go:build integration

package acceptance

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestArchiveCleanup(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	f.mkdir(f.env["CODEX_HOME"])
	database := filepath.Join(f.env["CODEX_HOME"], "state_5.sqlite")
	f.run("sqlite3", database, "CREATE TABLE threads (id TEXT, cwd TEXT, archived INTEGER, archived_at INTEGER, updated_at INTEGER);")
	created := lifecycleObject(t, lifecycleJSON(t, f.run(f.binary, "create", "--agent", "codex", "--owner-id", "archive-owner", "--json").stdout)["result"])
	path := lifecycleString(t, created, "path")
	id := lifecycleString(t, created, "id")
	branch := lifecycleString(t, created, "branch")

	f.write(filepath.Join(path, "tracked"), "unmerged committed work\n")
	f.gitAt(path, "add", "tracked")
	f.gitAt(path, "commit", "-qm", "keep unmerged work")

	now := time.Now().Unix()
	f.run("sqlite3", database, fmt.Sprintf("INSERT INTO threads VALUES ('archive-owner',%s,1,%d,%d);", sqlLiteral(f.repo), now, now))
	row := lifecycleRow(t, f.call("status"), "tasks", "id", id)
	lifecycleCheck(t, row["state"] == "active" && row["owner_status"] == "archived", "status confused task protection with owner archival: %v", row)

	filtered := f.run(f.binary, "status", "--owner-id", "archive-owner").stdout
	lifecycleCheck(t, strings.Contains(filtered, "Owner status: archived"), "filtered owner status omitted Codex archival: %s", filtered)

	// Default disabled, and a configured delay retains protection.
	f.run(f.binary, "cleanup-archived", "--apply", "--json")
	f.fail(f.binary, "internal-task-check", path)
	f.write(f.env["WORKTREE_CONFIG"], `{"archive_cleanup":{"enabled":true,"grace_period":"7d"}}`)
	f.run(f.binary, "cleanup-archived", "--apply", "--json")
	f.fail(f.binary, "internal-task-check", path)
	f.write(f.env["WORKTREE_CONFIG"], `{"archive_cleanup":{"enabled":true,"grace_period":"0"}}`)
	f.run(f.binary, "cleanup-archived", "--json")
	f.fail(f.binary, "internal-task-check", path)
	// Dirty work survives automatic retirement and can be recovered on the retained branch.
	f.write(filepath.Join(path, "valuable"), "keep my work\n")
	f.run(f.binary, "cleanup-archived", "--apply", "--json")
	//nolint:gosec // rationale: Read the test-owned allocated checkout to verify preservation.
	if data, err := os.ReadFile(filepath.Join(path, "valuable")); err != nil || string(data) != "keep my work\n" {
		t.Fatalf("lost dirty work: %q %v", data, err)
	}

	// Missing archive metadata must retain this task and ancestors, while other checkouts remain eligible.
	unrelatedRepo := filepath.Join(f.root, "unrelated-repo")
	unrelatedPath := filepath.Join(f.root, "unrelated-checkout")
	f.mkdir(unrelatedRepo)
	f.gitAt(unrelatedRepo, "init", "-q", "--initial-branch=main")
	f.gitAt(unrelatedRepo, "commit", "--allow-empty", "-qm", "initial")
	f.gitAt(unrelatedRepo, "worktree", "add", "-qb", "unrelated", unrelatedPath, "main")
	siblingPath := filepath.Join(f.repo, ".worktrees", "unrelated-sibling")
	f.git("worktree", "add", "-qb", "unrelated-sibling", siblingPath, "main")
	f.run(f.binary, "internal-task-check", unrelatedPath)
	f.run(f.binary, "internal-task-check", siblingPath)
	f.run("sqlite3", database, "ALTER TABLE threads RENAME TO unavailable;")
	row = lifecycleRow(t, f.call("status"), "tasks", "id", id)
	lifecycleCheck(t, row["owner_status"] == "unavailable", "database failure looked like missing owner: %v", row)
	f.fail(f.binary, "cleanup-archived", "--apply", "--json")
	f.fail(f.binary, "internal-task-check", path)
	f.fail(f.binary, "internal-task-check", f.repo)

	for _, candidate := range []string{unrelatedPath, siblingPath} {
		f.run(f.binary, "internal-task-check", candidate)
		f.run(f.binary, "prune", "--worktree", candidate, "--apply", "--json")

		if _, err := os.Lstat(candidate); !os.IsNotExist(err) {
			t.Fatalf("unrelated checkout was not pruned: %s: %v", candidate, err)
		}
	}

	f.run("sqlite3", database, "ALTER TABLE unavailable RENAME TO threads;")
	f.run("sqlite3", database, "UPDATE threads SET archived=0;")
	row = lifecycleRow(t, f.call("status"), "tasks", "id", id)
	lifecycleCheck(t, row["owner_status"] == "unarchived", "expected unarchived owner: %v", row)
	f.run("sqlite3", database, "UPDATE threads SET id='different-thread';")
	row = lifecycleRow(t, f.call("status"), "tasks", "id", id)
	lifecycleCheck(t, row["owner_status"] == "not_found", "different owner at same cwd matched task: %v", row)
	f.run("sqlite3", database, "UPDATE threads SET id='archive-owner';")

	f.fail(f.binary, "internal-task-check", path)
	f.run(f.binary, "prune", "--worktree", path, "--apply", "--json")
	f.run("sqlite3", database, "UPDATE threads SET archived=1;")
	// An active sibling session also protects the checkout.
	f.run("sqlite3", database, fmt.Sprintf("INSERT INTO threads VALUES ('sibling',%s,0,NULL,%d);", sqlLiteral(path), now))
	f.fail(f.binary, "internal-task-check", path)
	moved := filepath.Join(f.repo, ".worktrees", "moved")
	f.git("worktree", "move", path, moved)
	f.run("sqlite3", database, fmt.Sprintf("UPDATE threads SET cwd=%s WHERE id='sibling';", sqlLiteral(moved)))
	f.fail(f.binary, "internal-task-check", moved)
	// A replacement registration at the old path must never be authorized by this task.
	f.git("worktree", "add", "-qb", "replacement", path, "main")
	f.fail(f.binary, "internal-archive-prune", id, path)
	f.run(f.binary, "cleanup-archived", "--apply", "--json")
	f.git("worktree", "remove", path)
	f.git("worktree", "move", moved, path)
	f.run("sqlite3", database, "DELETE FROM threads WHERE id='sibling';")
	lifecycleRemove(f, filepath.Join(path, "valuable"))
	f.write(filepath.Join(f.repo, ".git", "info", "exclude"), "private\n")
	f.write(filepath.Join(path, "private"), "valuable ignored artifact\n")
	f.run(f.binary, "cleanup-archived", "--apply", "--json")

	if _, err := os.Stat(filepath.Join(path, "private")); err != nil {
		t.Fatal(err)
	}

	lifecycleRemove(f, filepath.Join(path, "private"))

	report := f.run(f.binary, "cleanup-archived", "--apply", "--json").stdout
	if !strings.Contains(report, `"outcome":"removed"`) {
		t.Fatalf("expected confirmed removal: %s", report)
	}

	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("checkout remains: %v", err)
	}

	f.git("show-ref", "--verify", "refs/heads/"+branch)
	lifecycleCheck(t, f.git("show", branch+":tracked") == "unmerged committed work", "unmerged commit lost")
	finished := lifecycleObject(t, lifecycleJSON(t, f.run(f.binary, "finish", id, "--json").stdout)["result"])
	lifecycleCheck(t, finished["state"] == "finished", "unexpected state: %v", finished)
}

func sqlLiteral(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "''") + "'"
}

func TestArchiveWatcher(t *testing.T) {
	f := newFixture(t)
	f.mkdir(f.env["CODEX_HOME"])
	f.run("sqlite3", filepath.Join(f.env["CODEX_HOME"], "state_5.sqlite"), "CREATE TABLE threads (id TEXT, cwd TEXT, archived INTEGER, archived_at INTEGER, updated_at INTEGER);")

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	//nolint:gosec // rationale: Exercise the test-built executable and fixed watcher arguments.
	child := exec.CommandContext(ctx, f.binary, "cleanup-archived", "--apply", "--watch", "10ms", "--json")

	child.Dir = f.repo
	for key, value := range f.env {
		child.Env = append(child.Env, key+"="+value)
	}

	stdout, err := child.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}

	if err = child.Start(); err != nil {
		t.Fatal(err)
	}

	defer func() {
		cancel()

		if child.ProcessState == nil {
			if waitErr := child.Wait(); waitErr != nil && !t.Failed() {
				t.Errorf("watcher cleanup: %v", waitErr)
			}
		}
	}()

	decoder := json.NewDecoder(stdout)

	var event map[string]any
	if err = decoder.Decode(&event); err != nil {
		t.Fatal(err)
	}

	lifecycleCheck(t, lifecycleObject(t, event["result"])["enabled"] == false, "default watcher unexpectedly enabled: %v", event)
	f.write(f.env["WORKTREE_CONFIG"], `{"archive_cleanup":{"enabled":true,"grace_period":"0"}}`)

	for {
		if err = decoder.Decode(&event); err != nil {
			t.Fatal(err)
		}

		if lifecycleObject(t, event["result"])["enabled"] == true {
			break
		}
	}

	if err = child.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}

	if err = child.Wait(); err != nil {
		t.Fatal(err)
	}
}

func TestPruneArchivedCodexOwner(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	f.mkdir(f.env["CODEX_HOME"])
	database := filepath.Join(f.env["CODEX_HOME"], "state_5.sqlite")
	f.run("sqlite3", database, "CREATE TABLE threads (id TEXT, cwd TEXT, archived INTEGER, archived_at INTEGER, updated_at INTEGER);")
	f.write(f.env["WORKTREE_CONFIG"], `{"archive_cleanup":{"enabled":true,"grace_period":"24h"}}`)
	created := lifecycleObject(t, lifecycleJSON(t, f.run(f.binary, "create", "--agent", "codex", "--owner-id", "prune-owner", "--json").stdout)["result"])
	path := lifecycleString(t, created, "path")
	id := lifecycleString(t, created, "id")
	branch := lifecycleString(t, created, "branch")
	gitdir := lifecycleString(t, created, "gitdir")

	now := time.Now().Unix()
	f.run("sqlite3", database, fmt.Sprintf("INSERT INTO threads VALUES ('prune-owner',%s,1,%d,%d);", sqlLiteral(f.repo), now, now))

	args := []string{"prune", "--worktree", path, "-a", "0"}
	row := lifecycleRow(t, f.call(args...), "worktrees", "path", path)
	lifecycleCheck(t, row["reason"] == "active task", "grace period did not protect checkout: %v", row)

	f.run("sqlite3", database, fmt.Sprintf("UPDATE threads SET archived_at=%d,updated_at=%d;", now-172800, now-172800))
	f.write(filepath.Join(path, "local-work"), "retain local edits")

	row = lifecycleRow(t, f.call(args...), "worktrees", "path", path)
	lifecycleCheck(t, row["reason"] == "dirty", "archival bypassed dirty-file check: %v", row)
	f.fail(f.binary, "internal-task-check", path)
	lifecycleRemove(f, filepath.Join(path, "local-work"))

	row = lifecycleRow(t, f.call(args...), "worktrees", "path", path)
	reason := lifecycleString(t, row, "reason")
	lifecycleCheck(t, row["action"] == "remove" && strings.Contains(reason, "Codex owner archived at") && strings.Contains(reason, "(2d 0h ago)"),
		"archived preview did not show eligibility and archive age: %v", row)
	f.fail(f.binary, "internal-task-check", path)

	wrappers := filepath.Join(f.root, "archive-race")
	f.mkdir(wrappers)
	counter := lifecycleQuote(filepath.Join(f.root, "activity-count"))
	wrapper := "#!/bin/sh\nn=0\n" +
		"[ ! -f " + counter + " ] || n=$(cat " + counter + ")\n" +
		"n=$((n+1))\nprintf '%s\\n' \"$n\" > " + counter + "\n" +
		"if [ \"$n\" -eq 2 ]; then exec sqlite3 " + lifecycleQuote(database) + " 'UPDATE threads SET archived=0;'; fi\n"
	lifecycleExecutable(f, filepath.Join(wrappers, "lsof"), wrapper)
	originalPath := f.env["PATH"]
	f.env["PATH"] = wrappers + string(os.PathListSeparator) + originalPath
	rejected := f.call(append(args, "--apply")...)
	retained := lifecycleRow(t, rejected, "worktrees", "path", path)
	lifecycleCheck(t, retained["outcome"] == "retained" && f.exists(path) &&
		strings.TrimSpace(f.read(filepath.Join(gitdir, "locked"))) == "worktree-manager:"+id,
		"reopened Codex owner did not retain its worktree and lock: %v", retained)

	f.env["PATH"] = originalPath
	f.run("sqlite3", database, "UPDATE threads SET archived=1;")

	report := f.call(append(args, "--apply")...)
	row = lifecycleRow(t, report, "worktrees", "path", path)
	lifecycleCheck(t, row["outcome"] == "removed", "ordinary prune did not remove a clean archived task: %v", row)
	f.git("show-ref", "--verify", "refs/heads/"+branch)

	finished := lifecycleRow(t, f.call("status"), "tasks", "id", id)
	lifecycleCheck(t, finished["state"] == "finished", "successful prune did not finish the task: %v", finished)
}
