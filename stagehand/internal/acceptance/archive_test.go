//go:build integration

package acceptance

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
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

	// The former entry points reject apply without touching the checkout.
	for _, command := range []string{"cleanup-archived", "legacy-cleanup"} {
		result := f.execute(f.repo, f.binary, command, "--apply", "--json")
		lifecycleCheck(t, result.code == 2 && strings.Contains(result.stdout, "unknown command: "+command) && f.exists(path),
			"former cleanup command still accepted apply: %s, %v", command, result)
	}

	pruneArgs := []string{"prune", "--worktree", path, "--accept-recent", "--accept-unmerged"}

	for _, config := range []string{"", `{"archive_cleanup":{"enabled":true,"grace_period":"7d"}}`} {
		if config != "" {
			f.write(f.env["WORKTREE_CONFIG"], config)
		}

		report := f.call(append(pruneArgs, "--apply")...)
		retained := lifecycleRow(t, report, "worktrees", "path", path)
		lifecycleCheck(t, retained["reason"] == "active task" && f.exists(path), "archive protection was lost: %v", retained)
	}

	f.write(f.env["WORKTREE_CONFIG"], `{"archive_cleanup":{"enabled":true,"grace_period":"0"}}`)
	f.call(pruneArgs...)
	f.fail(f.binary, "internal-task-check", path)

	// A dirty archive candidate must keep both its local changes and task protection.
	f.write(filepath.Join(path, "valuable"), "keep my work\n")
	report := f.call(append(pruneArgs, "--apply")...)
	retained := lifecycleRow(t, report, "worktrees", "path", path)
	lifecycleCheck(t, retained["reason"] == "dirty" && f.read(filepath.Join(path, "valuable")) == "keep my work\n",
		"dirty archive candidate was not retained: %v", retained)
	f.fail(f.binary, "internal-task-check", path)

	// Older releases could finish a task before removing its checkout.
	f.git("worktree", "unlock", path)
	taskFile := filepath.Join(f.env["XDG_STATE_HOME"], "worktree-manager", "tasks", id+".json")
	record := lifecycleJSON(t, f.read(taskFile))
	record["state"] = "finished"
	record["archive_retired"] = true

	data, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}

	f.write(taskFile, string(data))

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
	f.git("worktree", "move", "--force", "--force", path, moved)
	f.run("sqlite3", database, fmt.Sprintf("UPDATE threads SET cwd=%s WHERE id='sibling';", sqlLiteral(moved)))
	f.fail(f.binary, "internal-task-check", moved)
	// A replacement registration at the old path must never be authorized by this task.
	f.git("worktree", "add", "-qb", "replacement", path, "main")
	f.run(f.binary, "internal-task-check", path)

	movedReport := f.call("prune", "--worktree", moved, "--apply")
	movedRow := lifecycleRow(t, movedReport, "worktrees", "path", moved)
	lifecycleCheck(t, movedRow["reason"] == "active task" && f.exists(moved) && f.exists(path),
		"prune lost the retained task or affected the replacement checkout: %v", movedRow)
	f.git("worktree", "remove", path)
	f.git("worktree", "move", "--force", "--force", moved, path)
	f.run("sqlite3", database, "DELETE FROM threads WHERE id='sibling';")
	lifecycleRemove(f, filepath.Join(path, "valuable"))
	f.write(filepath.Join(f.repo, ".git", "info", "exclude"), "private\n")
	f.write(filepath.Join(path, "private"), "valuable ignored artifact\n")
	f.call(append(pruneArgs, "--apply")...)

	if _, err := os.Stat(filepath.Join(path, "private")); err != nil {
		t.Fatal(err)
	}

	lifecycleRemove(f, filepath.Join(path, "private"))

	report = f.call(append(pruneArgs, "--apply")...)
	removed := lifecycleRow(t, report, "worktrees", "path", path)
	lifecycleCheck(t, removed["outcome"] == "removed", "expected confirmed removal: %v", removed)

	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("checkout remains: %v", err)
	}

	f.git("show-ref", "--verify", "refs/heads/"+branch)
	lifecycleCheck(t, f.git("show", branch+":tracked") == "unmerged committed work", "unmerged commit lost")
	finished := lifecycleRow(t, f.call("status"), "tasks", "id", id)
	lifecycleCheck(t, finished["state"] == "finished", "unexpected legacy state: %v", finished)
}

func sqlLiteral(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "''") + "'"
}

func TestPruneArchivedCodexOwner(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	f.mkdir(f.env["CODEX_HOME"])
	database := filepath.Join(f.env["CODEX_HOME"], "state_5.sqlite")
	f.run("sqlite3", database, "CREATE TABLE threads (id TEXT, cwd TEXT, archived INTEGER, archived_at INTEGER, updated_at INTEGER);")
	created := lifecycleObject(t, lifecycleJSON(t, f.run(f.binary, "create", "--agent", "codex", "--owner-id", "prune-owner", "--json").stdout)["result"])
	path := lifecycleString(t, created, "path")
	id := lifecycleString(t, created, "id")
	branch := lifecycleString(t, created, "branch")
	gitdir := lifecycleString(t, created, "gitdir")

	now := time.Now().Unix()
	f.run("sqlite3", database, fmt.Sprintf("INSERT INTO threads VALUES ('prune-owner',%s,1,%d,%d);", sqlLiteral(f.repo), now, now))

	args := []string{"prune", "--worktree", path, "-a", "0"}
	preview := f.run(f.binary, "prune", "--all").stdout
	lifecycleCheck(t, strings.Contains(preview, "stagehand config --archive-cleanup on"), "missing guidance for a protected task: %s", preview)

	f.run(f.binary, "config", "--archive-cleanup", "on", "--grace-period", "24h")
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
		"if [ \"$n\" -eq 4 ]; then exec sqlite3 " + lifecycleQuote(database) + " 'UPDATE threads SET archived=0;'; fi\n"
	lifecycleExecutable(f, filepath.Join(wrappers, "lsof"), wrapper)
	originalPath := f.env["PATH"]
	f.env["PATH"] = wrappers + string(os.PathListSeparator) + originalPath
	rejected := f.callFail(append(args, "--apply")...)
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
	lifecycleCheck(t, finished["state"] == "removed", "successful prune did not finish the task: %v", finished)
}

func TestFinishArchivedOwner(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	f.mkdir(f.env["CODEX_HOME"])
	database := filepath.Join(f.env["CODEX_HOME"], "state_5.sqlite")
	f.run("sqlite3", database, "CREATE TABLE threads (id TEXT, cwd TEXT, archived INTEGER, archived_at INTEGER, updated_at INTEGER);")
	f.env["WORKTREE_AGENT"] = "codex"
	f.env["WORKTREE_OWNER_ID"] = "archive-owner"
	created := f.call("start")
	path := lifecycleString(t, created, "path")
	now := time.Now().Unix()
	f.run("sqlite3", database, fmt.Sprintf("INSERT INTO threads VALUES ('archive-owner',%s,1,%d,%d);", sqlLiteral(f.repo), now, now))
	f.write(f.env["WORKTREE_CONFIG"], `{"archive_cleanup":{"enabled":true,"grace_period":"0"}}`)
	result := f.call("finish", path)
	lifecycleCheck(t, result["state"] == "removed" && !f.exists(path), "explicit finish conflicted with archive eligibility: %v", result)
}

func TestStaleOwnerRemainsProtected(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	f.mkdir(f.env["CODEX_HOME"])
	database := filepath.Join(f.env["CODEX_HOME"], "state_5.sqlite")
	f.run("sqlite3", database, "CREATE TABLE threads (id TEXT, cwd TEXT, archived INTEGER, archived_at INTEGER, updated_at INTEGER);")
	created := lifecycleObject(t, lifecycleJSON(t, f.run(f.binary, "create", "--agent", "codex", "--owner-id", "old-owner", "--json").stdout)["result"])
	path := lifecycleString(t, created, "path")
	gitdir := lifecycleString(t, created, "gitdir")
	id := lifecycleString(t, created, "id")
	now := time.Now().Add(-16 * 24 * time.Hour).Unix()
	f.run("sqlite3", database, fmt.Sprintf("INSERT INTO threads VALUES ('old-owner',%s,0,0,%d);", sqlLiteral(path), now))
	f.run(f.binary, "config", "--archive-cleanup", "on")

	for _, args := range [][]string{
		{"prune", "-a", "0"},
		{"prune", "--all", "-a", "0"},
		{"prune", "--worktree", path, "-a", "0", "--apply"},
	} {
		row := lifecycleRow(t, f.call(args...), "worktrees", "path", path)
		detail := lifecycleString(t, row, "task_protection")
		lifecycleCheck(t, row["reason"] == "active task" && row["action"] == "skip" &&
			strings.Contains(detail, "owner unarchived; stale") && f.exists(path) &&
			strings.TrimSpace(f.read(filepath.Join(gitdir, "locked"))) == "worktree-manager:"+id,
			"stale owner lost durable protection or diagnostic: %v", row)
	}

	row := lifecycleRow(t, f.call("prune", "-a", "0", "--task-stale-hours", "400"), "worktrees", "path", path)
	lifecycleCheck(t, !strings.Contains(lifecycleString(t, row, "task_protection"), "stale"),
		"independent activity threshold was ignored: %v", row)
}
