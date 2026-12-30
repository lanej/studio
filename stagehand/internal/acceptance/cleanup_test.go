//go:build integration

package acceptance

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

func cleanupCopyEnv(input map[string]string) map[string]string {
	result := make(map[string]string, len(input))
	for name, value := range input {
		result[name] = value
	}

	return result
}

func cleanupEnv(input map[string]string) []string {
	result := make([]string, 0, len(input))
	for name, value := range input {
		result = append(result, name+"="+value)
	}

	sort.Strings(result)

	return result
}

func cleanupRemove(t *testing.T, path string) {
	t.Helper()

	if err := os.RemoveAll(path); err != nil {
		t.Fatal(err)
	}
}

func cleanupChmod(t *testing.T, path string, mode os.FileMode) {
	t.Helper()

	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}

func cleanupStatus(t *testing.T, output, path string) string {
	t.Helper()
	header := cleanupHeader(t, output)
	line := cleanupLine(t, output, path)
	start, end := strings.Index(header, "STATUS"), strings.Index(header, "REASON")
	cleanupRequire(t, start >= 0 && end > start && len(line) >= end, "invalid status table: %s", output)

	return strings.TrimSpace(line[start:end])
}

func cleanupTerminal(f *fixture, root, name, command string) result {
	f.t.Helper()

	script, err := exec.LookPath("script")
	if err != nil {
		f.t.Fatal("native script utility required for terminal acceptance: ", err)
	}

	logPath := filepath.Join(f.root, name+".log")
	terminalArgs := []string{script, "-q", logPath, "/bin/sh", "-c", command}

	if runtime.GOOS == "linux" {
		terminalArgs = []string{script, "-q", "-e", "-c", command, logPath}
	}

	return f.execute(root, terminalArgs...)
}

func TestCleanupSweep(t *testing.T) {
	f := newFixture(t)
	root := filepath.Join(f.root, "src")
	app := filepath.Join(root, "group/team app")
	library := filepath.Join(f.root, "z-library-primary")
	project := func(path, branch string) {
		f.project(path, branch)
		f.gitAt(path, "update-ref", "refs/remotes/origin/"+branch, "HEAD")
		f.gitAt(path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/"+branch)
	}
	project(app, "main")
	project(library, "trunk")

	nested := filepath.Join(app, "vendor/nested-project")
	project(nested, "main")

	add := func(repo, path string, args ...string) {
		f.gitAt(repo, append([]string{"worktree", "add"}, append(args, path)...)...)
	}
	nestedCheckout := filepath.Join(nested, ".worktrees/retained")
	add(nested, nestedCheckout, "--detach")

	disposable := filepath.Join(app, ".worktrees/merged")
	add(app, disposable, "-b", "completed-task")
	pooled := filepath.Join(app, ".worktrees/.treehouse/app-fixture/1/app-1")
	add(app, pooled, "--detach")
	f.mkdir(filepath.Join(disposable, "node_modules"))
	cleanupPayload(t, filepath.Join(disposable, "node_modules/disposable-cache"), 2*1024*1024)
	dirty := filepath.Join(app, ".worktrees/unfinished")
	add(app, dirty, "--detach")
	f.write(filepath.Join(dirty, ".gitignore"), "unfinished edit\n")
	missing := filepath.Join(app, ".worktrees/abandoned")
	add(app, missing, "--detach")
	cleanupRemove(t, missing)

	hidden := filepath.Join(app, ".worktrees/hidden-index")
	add(app, hidden, "--detach")
	f.gitAt(hidden, "update-index", "--assume-unchanged", ".gitignore")
	f.write(filepath.Join(hidden, ".gitignore"), "edit hidden from git status\n")
	cleanupRequire(t, f.gitAt(hidden, "status", "--porcelain") == "", "assume unchanged fixture visible")

	evidence := filepath.Join(app, ".worktrees/evidence")
	add(app, evidence, "--detach")
	f.mkdir(filepath.Join(evidence, "evidence"))
	f.write(filepath.Join(evidence, "evidence/report.txt"), "retain ignored evidence")
	locked := filepath.Join(app, ".worktrees/pinned")
	add(app, locked, "--detach")
	f.gitAt(app, "worktree", "lock", "--reason", "Keep this checkout", locked)
	f.gitAt(app, "commit", "--allow-empty", "-qm", "Advance the merged base without file changes")
	f.gitAt(app, "update-ref", "refs/remotes/origin/main", "HEAD")
	operation := filepath.Join(app, ".worktrees/unfinished-merge")
	f.gitAt(app, "worktree", "add", "-b", "merge-in-progress", operation, "HEAD~1")
	f.gitAt(operation, "merge", "--no-ff", "--no-commit", "main")
	cleanupRequire(t, f.gitAt(operation, "status", "--porcelain") == "", "merge fixture dirty")

	dependencies := filepath.Join(root, "library linked checkout")
	add(library, dependencies, "--detach")
	f.mkdir(filepath.Join(dependencies, "node_modules"))
	cleanupPayload(t, filepath.Join(dependencies, "node_modules/disposable-cache"), 65536)
	completed := filepath.Join(library, ".worktrees/completed")
	add(library, completed, "--detach")
	active := filepath.Join(library, ".worktrees/background")
	add(library, active, "--detach")

	conflictNames := []string{"largest file.txt", "a\tfile.txt", "small-1.txt", "small-2.txt"}

	for _, name := range conflictNames {
		f.write(filepath.Join(app, name), "original\n")
	}

	f.write(filepath.Join(app, "binary.dat"), "\x00original")
	f.write(filepath.Join(app, "mode.txt"), "original\n")
	f.gitAt(app, "add", ".")
	f.gitAt(app, "commit", "-qm", "Initialize conflicting files")
	conflicted := filepath.Join(app, ".worktrees/conflicted")
	add(app, conflicted, "-b", "conflict-report")

	for _, name := range conflictNames {
		f.write(filepath.Join(conflicted, name), "head\n")
		f.write(filepath.Join(app, name), "base\n")
	}

	f.write(filepath.Join(conflicted, "largest file.txt"), strings.Repeat("head\n", 7))
	f.write(filepath.Join(app, "largest file.txt"), strings.Repeat("base\n", 2))
	f.write(filepath.Join(conflicted, "binary.dat"), "\x00head")
	f.write(filepath.Join(app, "binary.dat"), "\x00base")
	cleanupChmod(t, filepath.Join(conflicted, "mode.txt"), 0o755)
	f.gitAt(app, "rm", "-q", "mode.txt")
	f.gitAt(conflicted, "commit", "-qam", "Conflicting HEAD edits")
	f.gitAt(app, "commit", "-qam", "Conflicting base edits")
	f.gitAt(app, "update-ref", "refs/remotes/origin/main", "HEAD")
	conflictHead := f.gitAt(conflicted, "rev-parse", "HEAD")
	conflictIndex := f.read(f.gitAt(conflicted, "rev-parse", "--path-format=absolute", "--git-path", "index"))
	codexDirectory := filepath.Join(f.root, "codex")
	f.mkdir(codexDirectory)
	f.env["CODEX_HOME"] = codexDirectory

	codexAlias := filepath.Join(f.root, "codex-worktree-alias")
	if err := os.Symlink(app, codexAlias); err != nil {
		t.Fatal(err)
	}

	database := filepath.Join(codexDirectory, "state_5.sqlite")
	databaseBefore := ""

	hasSQLite := false
	if sqlite, err := exec.LookPath("sqlite3"); err == nil {
		hasSQLite = true
		sqlQuote := func(text string) string { return "'" + strings.ReplaceAll(text, "'", "''") + "'" }
		sql := "CREATE TABLE threads (id TEXT,cwd TEXT,name TEXT,title TEXT,source TEXT,updated_at INTEGER,archived INTEGER);"

		for _, row := range [][]string{{"latest", filepath.Join(codexAlias, ".worktrees/conflicted"), "Resolve\tcleanup conflicts", "Original long prompt", "cli", "100", "0"}, {"older", filepath.Join(conflicted, "src"), "Earlier conversation", "Old prompt", "vscode", "90", "1"}, {"helper", conflicted, "Review helper", "Helper prompt", `{"subagent":"review"}`, "200", "0"}, {"unrelated", conflicted + "-other", "Wrong conversation", "Other prompt", "cli", "300", "0"}} {
			values := make([]string, len(row))
			for index, value := range row {
				values[index] = sqlQuote(value)
			}

			sql += "INSERT INTO threads VALUES (" + strings.Join(values, ",") + ");"
		}

		setup := f.execute(f.root, sqlite, database, sql)
		cleanupRequire(t, setup.code == 0, "sqlite fixture: %s", setup.stderr)

		databaseBefore = f.read(database)
	} else {
		t.Log("sqlite3 unavailable: Codex metadata assertions omitted; cleanup protection assertions still run")
	}

	trigger, ready := filepath.Join(f.root, "start-background"), filepath.Join(f.root, "background-ready")
	wrappers := filepath.Join(f.root, "wrappers")
	f.mkdir(wrappers)
	cleanupExecutable(f, filepath.Join(wrappers, "git"), `#!/bin/sh
if [ -n "$WORKTREE_TEST_CHECKED_PATH" ] && [ "$1" = '-C' ] && [ "$3" = 'ls-files' ] && [ "$4" = '--others' ] && [ "$5" = '--ignored' ]; then printf %s "$2" > "$WORKTREE_TEST_CHECKED_PATH"; fi
before= previous= current=
for arg do before=$previous; previous=$current; current=$arg; done
if [ "$before" = 'worktree' ] && [ "$previous" = 'remove' ] && [ ! -e "$WORKTREE_TEST_TRIGGER" ]; then
 : > "$WORKTREE_TEST_TRIGGER"
 count=0
 while [ ! -e "$WORKTREE_TEST_READY" ]; do count=$((count+1)); [ "$count" -lt 500 ] || exit 9; sleep .01; done
fi
exec "$WORKTREE_TEST_GIT" "$@"
`)
	baseEnv := cleanupCopyEnv(f.env)
	toolEnv := cleanupCopyEnv(baseEnv)
	toolEnv["PATH"] = wrappers + string(os.PathListSeparator) + baseEnv["PATH"]
	toolEnv["WORKTREE_TEST_GIT"] = f.gitBinary
	toolEnv["WORKTREE_TEST_TRIGGER"] = trigger
	toolEnv["WORKTREE_TEST_READY"] = ready
	toolEnv["WORKTREE_TEST_ACTIVE"] = active
	process := exec.CommandContext(t.Context(), "/bin/sh", "-c", `while [ ! -e "$WORKTREE_TEST_TRIGGER" ]; do sleep .01; done
cd "$WORKTREE_TEST_ACTIVE" || exit 9
: > "$WORKTREE_TEST_READY"
exec sleep 600`)
	process.Dir = f.root

	process.Env = cleanupEnv(toolEnv)
	if err := process.Start(); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() {
		if process.Process != nil {
			if err := process.Process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
				t.Errorf("stop owned background fixture: %v", err)
			}
		}

		if err := process.Wait(); err != nil {
			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != -1 {
				t.Errorf("wait for owned background fixture: %v", err)
			}
		}
	})

	run := func(cwd string, env map[string]string, args ...string) string {
		saved := f.env

		f.env = env
		defer func() { f.env = saved }()

		return cleanupRun(f, cwd, 0, args...)
	}

	previewEnv := cleanupCopyEnv(baseEnv)
	previewEnv["TERM"] = "xterm"
	delete(previewEnv, "NO_COLOR")

	terminalRun := func(name, command string) result {
		f.env = previewEnv
		defer func() { f.env = baseEnv }()

		return cleanupTerminal(f, root, name, command)
	}

	// rationale: Opposing redirections keep each tested stream on a PTY while making crossed output observable separately.
	tableDiagnostics := filepath.Join(f.root, "table-stderr")
	previewEnv["WORKTREE_TEST_STREAM_CAPTURE"] = tableDiagnostics
	terminal := terminalRun("table-terminal", `exec "$WORKTREE_BINARY" prune 2>"$WORKTREE_TEST_STREAM_CAPTURE"`)
	coloredPreview := terminal.stdout
	cleanupRequire(t, terminal.code == 0 && terminal.stderr == "", "table terminal status=%d: %s%s", terminal.code, terminal.stdout, terminal.stderr)
	cleanupContains(t, coloredPreview, "\x1b[32m       7\x1b[0m", "\x1b[31m       1\x1b[0m", "\x1b[31mMerge conflicts:\x1b[0m")
	cleanupRequire(t, f.read(tableDiagnostics) == "" && !strings.Contains(coloredPreview, "Discovering repositories"), "nonterminal progress or table diagnostics crossed streams: %s%s", coloredPreview, f.read(tableDiagnostics))

	plainTablePath := filepath.Join(f.root, "progress-stdout")
	previewEnv["WORKTREE_TEST_STREAM_CAPTURE"] = plainTablePath
	progressTerminal := terminalRun("progress-terminal", `stty cols 120 rows 30 && exec "$WORKTREE_BINARY" prune >"$WORKTREE_TEST_STREAM_CAPTURE"`)
	progress := progressTerminal.stdout
	plainTable := f.read(plainTablePath)

	cleanupRequire(t, progressTerminal.code == 0 && progressTerminal.stderr == "", "progress terminal status=%d: %s%s", progressTerminal.code, progressTerminal.stdout, progressTerminal.stderr)
	cleanupContains(t, progress, "Discovering repositories 0/", "Scanning repositories 0/2 [", "Scanning repositories 1/2 [", "Scanning repositories 2/2 [", "\x1b[36m█", "░", "worktrees", "Worktrees — preparing metadata", "Worktrees — status / HEAD age / disk usage", "pending", "checking", "dirty /")
	cleanupRequire(t, strings.Index(progress, "Worktrees — preparing metadata") < strings.Index(progress, "Worktrees — status / HEAD age / disk usage"), "metadata preflight did not show pending rows first: %s", progress)
	cleanupContains(t, plainTable, "REPOSITORY", "DISK USAGE", "Repositories checked: 2")
	cleanupRequire(t, !strings.Contains(progress, "REPOSITORY") && !strings.Contains(progress, "Repositories checked:"), "table leaked to terminal stderr: %s", progress)
	cleanupRequire(t, !strings.Contains(plainTable, "Discovering repositories") && !strings.Contains(plainTable, "Scanning repositories") && !strings.Contains(plainTable, "\x1b["), "progress or color leaked to redirected stdout: %s", plainTable)

	streamsSeparated := func(table, diagnostics string) bool {
		return strings.Contains(table, "REPOSITORY") && !strings.Contains(table, "Discovering repositories") && strings.Contains(diagnostics, "Discovering repositories") && !strings.Contains(diagnostics, "REPOSITORY")
	}

	cleanupRequire(t, streamsSeparated(plainTable, progress), "cleanup streams are not separated")

	// rationale: A fixture-owned descriptor swap must contradict the same stream-boundary assertion.
	crossedTablePath := filepath.Join(f.root, "crossed-stdout")
	previewEnv["WORKTREE_TEST_STREAM_CAPTURE"] = crossedTablePath
	crossed := terminalRun("crossed-terminal", `exec 1>"$WORKTREE_TEST_STREAM_CAPTURE"; exec "$WORKTREE_BINARY" prune 3>&1 1>&2 2>&3`)
	cleanupRequire(t, crossed.code == 0 && crossed.stderr == "", "descriptor-swap fixture failed: %+v", crossed)
	cleanupContains(t, crossed.stdout, "REPOSITORY")
	cleanupRequire(t, !streamsSeparated(f.read(crossedTablePath), crossed.stdout), "descriptor swap escaped the stream-boundary assertion")

	zeroLine := cleanupLine(t, coloredPreview, "mode.txt")
	cleanupRequire(t, !regexp.MustCompile(`\x1b\[[0-9;]*m *0`).MatchString(zeroLine), "zero styled: %s", zeroLine)
	preview := regexp.MustCompile(`\x1b\[[0-9;]*[A-Za-z]`).ReplaceAllString(coloredPreview, "")
	preview = strings.ReplaceAll(strings.ReplaceAll(preview, "\r\n", "\n"), "\r", "\n")
	cleanupContains(t, preview, "Repositories checked: 2", "REPOSITORY", "BASE", "CODEX SESSION", "5 worktree(s) would be removed", "Estimated reclaimable space", "remove-registration", "reserved Treehouse pool", "ignored files", "hidden index flags", "Git operation in progress")
	cleanupRequire(t, strings.Count(preview, "DISK USAGE") == 1, "repeated report: %s", preview)

	if hasSQLite {
		cleanupContains(t, cleanupLine(t, preview, conflicted), "Resolve cleanup conflicts (+1 more)")
		cleanupRequire(t, !strings.Contains(preview, "Review helper") && !strings.Contains(preview, "Wrong conversation"), "wrong conversation: %s", preview)
		cleanupRequire(t, f.read(database) == databaseBefore, "Codex metadata modified")
	}

	cleanupRequire(t, !strings.Contains(preview, nested), "nested project discovered: %s", preview)
	cleanupRequire(t, f.exists(disposable) && f.exists(dependencies) && f.exists(completed), "preview deleted candidates")

	detailParts := strings.SplitN(preview, "Merge conflicts: "+conflicted+"\n", 2)
	cleanupRequire(t, len(detailParts) == 2, "missing conflict detail: %s", preview)
	details := detailParts[1]
	cleanupContains(t, details, "HEAD vs origin/main", "Showing 5 of 6 conflicting files; 1 more omitted", "HEAD +", "HEAD -", "BASE +", "BASE -", `a\tfile.txt`)
	cleanupRequire(t, !strings.Contains(details, "binary.dat"), "binary conflict not truncated: %s", details)
	fileParts := strings.SplitN(details, "FILE\n", 2)
	cleanupRequire(t, len(fileParts) == 2, "missing conflict file table: %s", details)
	fileLines := strings.Split(strings.SplitN(fileParts[1], "  Showing", 2)[0], "\n")
	cleanupRequire(t, strings.HasSuffix(fileLines[0], "largest file.txt") && reflect.DeepEqual(strings.Fields(fileLines[0])[:4], []string{"7", "1", "2", "1"}), "conflict ranking: %s", details)
	modeLine := cleanupLine(t, details, "mode.txt")
	cleanupRequire(t, reflect.DeepEqual(strings.Fields(modeLine)[:4], []string{"0", "0", "0", "1"}), "mode conflict: %s", details)
	cleanupRequire(t, f.gitAt(conflicted, "status", "--porcelain") == "" && f.gitAt(conflicted, "rev-parse", "HEAD") == conflictHead && f.read(f.gitAt(conflicted, "rev-parse", "--path-format=absolute", "--git-path", "index")) == conflictIndex, "conflict preview mutated checkout")
	header := cleanupHeader(t, preview)
	sizeAt, ageAt := strings.Index(header, "DISK USAGE"), strings.Index(header, "SIZE AGE")
	table := strings.SplitN(strings.SplitN(preview, header+"\n", 2)[1], "\n\n", 2)[0]
	sizes := []string{}
	numeric := []float64{}
	units := map[string]float64{"B": 1.0 / 1024, "KiB": 1, "MiB": 1024, "GiB": 1024 * 1024, "TiB": 1024 * 1024 * 1024, "PiB": 1024 * 1024 * 1024 * 1024}

	for _, line := range strings.Split(table, "\n") {
		if line == "" {
			continue
		}

		cleanupRequire(t, len(line) >= ageAt, "short size row: %s", line)
		size := strings.TrimSpace(line[sizeAt:ageAt])

		sizes = append(sizes, size)
		if size != "-" {
			fields := strings.Fields(size)
			cleanupRequire(t, len(fields) == 2, "invalid size: %s", size)

			value, parseErr := strconv.ParseFloat(fields[0], 64)
			if parseErr != nil {
				t.Fatal(parseErr)
			}

			numeric = append(numeric, value*units[fields[1]])
		}
	}

	cleanupRequire(t, len(sizes) > 1 && sizes[0] == "0 B" && len(numeric) == len(sizes) && sort.Float64sAreSorted(numeric), "unsorted/unknown sizes: %v", sizes)
	cleanupRequire(t, strings.Contains(strings.Join(sizes, " "), "MiB") && strings.Contains(strings.Join(sizes, " "), "KiB"), "missing mixed sizes: %v", sizes)

	result := run(f.root, toolEnv, "-y", root)
	cleanupRequire(t, !strings.Contains(result, "\x1b["), "nonterminal color: %s", result)
	cleanupContains(t, result, "Removed 4 worktree(s)", "Removed stale Git registration", "active process", "merge conflicts")
	cleanupRequire(t, !strings.Contains(f.gitAt(app, "worktree", "list", "--porcelain"), "worktree "+missing+"\n"), "missing checkout is still registered")
	cleanupRequire(t, !f.exists(disposable) && !f.exists(dependencies) && !f.exists(completed), "eligible candidates retained")

	for _, path := range []string{dirty, active, locked, pooled, nestedCheckout, operation, conflicted} {
		cleanupRequire(t, f.exists(path), "protected checkout removed: %s", path)
	}

	cleanupRequire(t, strings.Contains(f.gitAt(app, "worktree", "list", "--porcelain"), pooled), "pool unregistered")
	cleanupRequire(t, f.read(filepath.Join(dirty, ".gitignore")) == "unfinished edit\n" && f.read(filepath.Join(hidden, ".gitignore")) == "edit hidden from git status\n" && f.read(filepath.Join(evidence, "evidence/report.txt")) == "retain ignored evidence", "retained data changed")
	cleanupRequire(t, f.gitAt(app, "show-ref", "--verify", "refs/heads/completed-task") != "", "completed branch missing")
	cleanupRequire(t, f.gitAt(app, "status", "--porcelain") == "" && f.gitAt(library, "status", "--porcelain") == "", "primary checkout changed")
	add(library, dependencies, "--detach")
	f.gitAt(library, "worktree", "lock", "--reason", "Retain library discovery", dependencies)

	forceCheckout := filepath.Join(app, ".worktrees/discard-recent")
	add(app, forceCheckout, "-b", "force-unmerged")

	for _, name := range []string{"tracked.txt", "assumed.txt", "skipped.txt"} {
		text := "committed source\n"
		if name == "assumed.txt" {
			text = "committed assumed file\n"
		}

		if name == "skipped.txt" {
			text = "committed skipped file\n"
		}

		f.write(filepath.Join(forceCheckout, name), text)
	}

	f.gitAt(forceCheckout, "add", ".")

	recentEnv := cleanupCopyEnv(baseEnv)
	delete(recentEnv, "GIT_AUTHOR_DATE")
	delete(recentEnv, "GIT_COMMITTER_DATE")
	f.env = recentEnv
	f.gitAt(forceCheckout, "commit", "-qm", "Recent unmerged work")
	f.env = baseEnv
	forceHead := f.gitAt(forceCheckout, "rev-parse", "HEAD")
	f.gitAt(forceCheckout, "update-index", "--assume-unchanged", "assumed.txt")
	f.gitAt(forceCheckout, "update-index", "--skip-worktree", "skipped.txt")

	contents := map[string]string{"tracked.txt": "discard tracked edit\n", "assumed.txt": "discard hidden assumed edit\n", "skipped.txt": "discard hidden skipped edit\n", "untracked.txt": "discard untracked source\n", "evidence/report.txt": "discard ignored artifact\n"}

	f.mkdir(filepath.Join(forceCheckout, "evidence"))

	for name, text := range contents {
		f.write(filepath.Join(forceCheckout, name), text)
	}

	forceStatus := f.gitAt(forceCheckout, "status", "--porcelain")
	cleanupRequire(t, !strings.Contains(forceStatus, "assumed.txt") && !strings.Contains(forceStatus, "skipped.txt"), "hidden fixture visible: %s", forceStatus)

	detached := filepath.Join(app, ".worktrees/unmerged-detached")
	add(app, detached, "--detach")
	f.write(filepath.Join(detached, "detached.txt"), "retain detached work\n")
	f.gitAt(detached, "add", "detached.txt")
	f.gitAt(detached, "commit", "-qm", "Unmerged detached work")
	detachedHead := f.gitAt(detached, "rev-parse", "HEAD")
	mergeResult := f.execute(conflicted, f.gitBinary, "-c", "user.name=Cleanup check", "-c", "user.email=cleanup@example.invalid", "merge", "main")
	cleanupRequire(t, mergeResult.code == 1, "conflict merge status: %+v", mergeResult)
	cleanupRequire(t, f.gitAt(conflicted, "ls-files", "--unmerged") != "", "conflict merge had no unmerged entries")

	recheck := filepath.Join(app, ".worktrees/during-recheck")
	f.gitAt(app, "worktree", "add", "-b", "force-recheck-conflict", recheck, conflictHead)
	f.env = recentEnv
	f.gitAt(app, "commit", "--allow-empty", "-qm", "Recent merged base")
	f.env = baseEnv
	f.gitAt(app, "update-ref", "refs/remotes/origin/main", "HEAD")
	lateIgnored := filepath.Join(app, ".worktrees/late-ignored")
	add(app, lateIgnored, "--detach")
	lateHidden := filepath.Join(app, ".worktrees/late-hidden")
	f.gitAt(app, "worktree", "add", "--detach", lateHidden, "HEAD~1")
	protectedRegistration := f.gitAt(app, "worktree", "list", "--porcelain")
	forceIndexPath := f.gitAt(forceCheckout, "rev-parse", "--path-format=absolute", "--git-path", "index")
	forceIndexBefore := f.read(forceIndexPath)
	forcePreview := run(f.root, baseEnv, "--force", "-a", "0", root)
	cleanupRequire(t, strings.HasPrefix(forcePreview, "Dry-run (pass -y to remove).\n\nREPOSITORY"), "force preface: %s", forcePreview)
	cleanupContains(t, forcePreview, "discard local files", "retention checks overridden")

	for path, status := range map[string]string{forceCheckout: "force-remove", evidence: "force-remove", lateIgnored: "force-remove", lateHidden: "force-remove", pooled: "force-remove", detached: "force-remove", recheck: "force-remove"} {
		cleanupRequire(t, cleanupStatus(t, forcePreview, path) == status, "wrong status for %s: %s", path, forcePreview)
	}

	cleanupRequire(t, f.gitAt(app, "worktree", "list", "--porcelain") == protectedRegistration && f.read(forceIndexPath) == forceIndexBefore && f.gitAt(forceCheckout, "rev-parse", "HEAD") == forceHead && f.gitAt(forceCheckout, "status", "--porcelain") == forceStatus, "force preview mutated state")

	for name, text := range contents {
		cleanupRequire(t, f.read(filepath.Join(forceCheckout, name)) == text, "preview changed %s", name)
	}

	accepts := []string{"--accept-dirty", "--accept-ignored", "--accept-unmerged", "--accept-recent"}
	recentRetained := cleanupRows(t, cleanupObject(t, run(f.root, baseEnv, "--accept-dirty", "--accept-ignored", "--accept-unmerged", "--json", "--worktree", forceCheckout)))[forceCheckout]
	cleanupRequire(t, recentRetained["reason"] == "too new" && recentRetained["status"] == "skip (dirty,unmerged)", "recent acceptance: %+v", recentRetained)
	ignoredRetained := cleanupRows(t, cleanupObject(t, run(f.root, baseEnv, "--accept-dirty", "--accept-unmerged", "--accept-recent", "--json", "--worktree", forceCheckout)))[forceCheckout]
	cleanupRequire(t, ignoredRetained["reason"] == "ignored files" && ignoredRetained["status"] == "skip (dirty,unmerged,recent)", "ignored acceptance: %+v", ignoredRetained)
	singlePreview := cleanupObject(t, run(f.root, baseEnv, append(append([]string{}, accepts...), "--integrated", "--json", "--worktree", forceCheckout)...))
	singleRows := cleanupRows(t, singlePreview)
	single := singleRows[forceCheckout]
	expectedChecks := []any{"dirty", "ignored", "unmerged", "recent"}
	cleanupRequire(t, len(singleRows) == 1 && reflect.DeepEqual(singlePreview["accepted_checks"], expectedChecks) && single["action"] == "force-remove" && single["status"] == "force-remove (dirty,ignored,unmerged,recent)" && reflect.DeepEqual(single["accepted_conditions"], expectedChecks), "single acceptance: %+v", singlePreview)
	ageText, ok := single["head_age_seconds"].(string)
	age, parseErr := strconv.Atoi(ageText)
	cleanupRequire(t, ok && parseErr == nil && age < 24*3600, "wrong recent age: %+v", single)

	incompatible := f.execute(f.root, f.binary, "prune", "--force", "--wip-push", "-y", root)
	cleanupRequire(t, incompatible.code == 1 && strings.Contains(incompatible.stderr, "--force excludes --wip-push"), "incompatible acceptance: %+v", incompatible)
	cleanupRequire(t, f.exists(forceCheckout) && f.gitAt(app, "for-each-ref", "refs/heads/wip/cleanup/") == "", "incompatible operation changed state")
	checkedPath := filepath.Join(f.root, "last-inspected-checkout")
	lateMerge := filepath.Join(f.root, "merge-during-activity")

	realLSOF, err := exec.LookPath("lsof")
	if err != nil {
		t.Fatal(err)
	}

	cleanupExecutable(f, filepath.Join(wrappers, "lsof"), `#!/bin/sh
# Prune snapshots activity during preview and apply planning before the removal recheck.
counter="$WORKTREE_TEST_ACTIVITY_MARKER.calls"
n=0
if [ -f "$counter" ]; then n=$(cat "$counter"); fi
n=$((n+1))
printf '%s\n' "$n" > "$counter"
if [ "$n" -gt 2 ] && [ -f "$WORKTREE_TEST_CHECKED_PATH" ] && [ "$(cat "$WORKTREE_TEST_CHECKED_PATH")" = "$WORKTREE_TEST_RECHECK" ] && [ ! -e "$WORKTREE_TEST_ACTIVITY_MARKER" ]; then
 : > "$WORKTREE_TEST_ACTIVITY_MARKER"
 case "$WORKTREE_TEST_ACTIVITY_EVENT" in
 ignored) mkdir "$WORKTREE_TEST_RECHECK/evidence"; printf 'retain late ignored artifact\n' > "$WORKTREE_TEST_RECHECK/evidence/report.txt" ;;
 hidden) "$WORKTREE_TEST_GIT" -C "$WORKTREE_TEST_RECHECK" update-index --skip-worktree .gitignore || exit; printf 'retain late hidden edit\n' > "$WORKTREE_TEST_RECHECK/.gitignore" ;;
 merge) "$WORKTREE_TEST_GIT" -c user.name='Cleanup check' -c user.email=cleanup@example.invalid -C "$WORKTREE_TEST_RECHECK" merge main >/dev/null 2>&1; [ "$?" = 1 ] || exit 9 ;;
 *) exit 9 ;;
 esac
fi
exec "$WORKTREE_TEST_LSOF" "$@"
`)
	ignoredMarker := filepath.Join(f.root, "ignored-during-activity")

	ignoredEnv := cleanupCopyEnv(toolEnv)
	for key, value := range map[string]string{"WORKTREE_TEST_CHECKED_PATH": checkedPath, "WORKTREE_TEST_ACTIVITY_MARKER": ignoredMarker, "WORKTREE_TEST_ACTIVITY_EVENT": "ignored", "WORKTREE_TEST_RECHECK": lateIgnored, "WORKTREE_TEST_LSOF": realLSOF} {
		ignoredEnv[key] = value
	}

	ignoredRace := run(f.root, ignoredEnv, "--accept-recent", "-y", "--worktree", lateIgnored)
	cleanupRequire(t, f.exists(ignoredMarker), "ignored race did not run")
	cleanupContains(t, ignoredRace, "Removed 0 worktree(s)", "Retaining "+lateIgnored+": ignored files")
	cleanupRequire(t, f.read(filepath.Join(lateIgnored, "evidence/report.txt")) == "retain late ignored artifact\n" && strings.Contains(f.gitAt(app, "worktree", "list", "--porcelain"), lateIgnored), "late ignored data lost")
	hiddenMarker := filepath.Join(f.root, "hidden-edit-during-activity")
	hiddenEnv := cleanupCopyEnv(ignoredEnv)
	hiddenEnv["WORKTREE_TEST_ACTIVITY_MARKER"] = hiddenMarker
	hiddenEnv["WORKTREE_TEST_ACTIVITY_EVENT"] = "hidden"
	hiddenEnv["WORKTREE_TEST_RECHECK"] = lateHidden
	hiddenRace := run(f.root, hiddenEnv, "--accept-ignored", "-y", "--worktree", lateHidden)
	cleanupRequire(t, f.exists(hiddenMarker), "hidden race did not run")
	cleanupContains(t, hiddenRace, "Removed 0 worktree(s)", "Retaining "+lateHidden+": hidden index flags")
	cleanupRequire(t, f.read(filepath.Join(lateHidden, ".gitignore")) == "retain late hidden edit\n" && strings.Contains(f.gitAt(app, "worktree", "list", "--porcelain"), lateHidden), "late hidden data lost")
	dirtyResult := run(f.root, baseEnv, "--accept-dirty", "-y", root)
	cleanupContains(t, dirtyResult, "Removed 3 worktree(s)", "ignored files", "not merged")
	cleanupRequire(t, strings.HasPrefix(dirtyResult, "Applying cleanup.\n\nREPOSITORY") && cleanupStatus(t, dirtyResult, dirty) == "force-remove (dirty)" && cleanupStatus(t, dirtyResult, forceCheckout) == "skip (dirty)", "dirty acceptance: %s", dirtyResult)
	cleanupRequire(t, !f.exists(dirty) && !f.exists(hidden) && !f.exists(lateHidden) && f.exists(evidence) && f.exists(forceCheckout) && f.exists(detached), "dirty acceptance removed wrong candidates")
	cleanupRequire(t, f.read(filepath.Join(evidence, "evidence/report.txt")) == "retain ignored evidence", "ignored evidence changed")
	ignoredResult := run(f.root, baseEnv, "--accept-ignored", "-y", "--worktree", evidence)
	cleanupContains(t, ignoredResult, "Removed 1 worktree(s)")
	cleanupRequire(t, cleanupStatus(t, ignoredResult, evidence) == "remove (ignored)" && !f.exists(evidence) && f.exists(forceCheckout), "ignored acceptance: %s", ignoredResult)

	forceEnv := cleanupCopyEnv(ignoredEnv)
	forceEnv["WORKTREE_TEST_ACTIVITY_MARKER"] = lateMerge
	forceEnv["WORKTREE_TEST_ACTIVITY_EVENT"] = "merge"
	forceEnv["WORKTREE_TEST_RECHECK"] = recheck
	forceResult := run(f.root, forceEnv, append(append([]string{}, accepts...), "-y", root)...)
	cleanupContains(t, forceResult, "Removed 2 worktree(s)", "Retaining "+recheck+": unresolved conflicts")
	cleanupRequire(t, f.exists(lateMerge), "late merge did not run")
	appRegistration := f.gitAt(app, "worktree", "list", "--porcelain")

	libraryRegistration := f.gitAt(library, "worktree", "list", "--porcelain")
	for _, path := range []string{forceCheckout, dirty, hidden, evidence, lateIgnored, lateHidden} {
		cleanupRequire(t, !f.exists(path) && !strings.Contains(appRegistration, "worktree "+path+"\n"), "removed checkout registered/present: %s", path)
	}

	for _, path := range []string{app, pooled, locked, operation, conflicted, recheck, detached} {
		cleanupRequire(t, f.exists(path) && strings.Contains(appRegistration, "worktree "+path+"\n"), "protected checkout removed/unregistered: %s", path)
	}

	for _, path := range []string{active, dependencies} {
		cleanupRequire(t, f.exists(path) && strings.Contains(libraryRegistration, "worktree "+path+"\n"), "protected library checkout lost: %s", path)
	}

	cleanupRequire(t, f.gitAt(recheck, "ls-files", "--unmerged") != "" && f.exists(f.gitAt(recheck, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD")), "late merge was not retained")
	cleanupRequire(t, f.gitAt(app, "rev-parse", "refs/heads/force-recheck-conflict") == conflictHead, "recheck branch changed")
	cleanupRequire(t, f.gitAt(detached, "rev-parse", "HEAD") == detachedHead && f.read(filepath.Join(detached, "detached.txt")) == "retain detached work\n", "detached work changed")
	cleanupRequire(t, f.gitAt(app, "rev-parse", "refs/heads/force-unmerged") == forceHead, "unmerged branch lost")

	for name, text := range map[string]string{"tracked.txt": "committed source", "assumed.txt": "committed assumed file", "skipped.txt": "committed skipped file"} {
		cleanupRequire(t, f.gitAt(app, "show", "force-unmerged:"+name) == text, "branch lost %s", name)
	}

	t.Logf("Cleanup parity retained protected work and exercised removal rechecks across %d source conflict names", len(conflictNames))
}

func TestPruneStaleRegistrations(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	task := f.call("create", "--agent", "codex", "--owner-id", "active-owner")
	protected := lifecycleString(t, task, "path")
	f.git("worktree", "unlock", protected)

	if err := os.RemoveAll(protected); err != nil {
		t.Fatal(err)
	}

	path := filepath.Join(f.root, "stale")
	f.git("worktree", "add", "-qb", "stale", path)

	gitdir := strings.TrimSpace(f.gitAt(path, "rev-parse", "--absolute-git-dir"))
	if err := os.RemoveAll(path); err != nil {
		t.Fatal(err)
	}

	staged := filepath.Join(f.root, "staged")
	f.git("worktree", "add", "-qb", "staged", staged)
	f.write(filepath.Join(staged, "staged-only"), "preserved index entry\n")
	f.gitAt(staged, "add", "staged-only")

	if err := os.RemoveAll(staged); err != nil {
		t.Fatal(err)
	}

	locked := filepath.Join(f.root, "locked-stale")
	f.git("worktree", "add", "-qb", "locked-stale", locked)
	f.git("worktree", "lock", locked)

	if err := os.RemoveAll(locked); err != nil {
		t.Fatal(err)
	}

	detached := filepath.Join(f.root, "detached-stale")
	f.git("worktree", "add", "-q", "--detach", detached)
	f.gitAt(detached, "commit", "--allow-empty", "-qm", "detached work")

	if err := os.RemoveAll(detached); err != nil {
		t.Fatal(err)
	}

	goneParent := filepath.Join(f.root, "gone-parent")
	unavailable := filepath.Join(goneParent, "stale")
	f.mkdir(goneParent)
	f.git("worktree", "add", "-qb", "unavailable-parent", unavailable)

	if err := os.RemoveAll(goneParent); err != nil {
		t.Fatal(err)
	}

	f.fail(f.binary, "prune", "--worktree", unavailable)

	preview := f.call("prune")
	for candidate, expected := range map[string]string{
		path: "missing checkout; remove Git registration", locked: "locked",
		detached: "HEAD has no surviving branch or tag", protected: "active task",
		staged:      "staged changes in missing checkout",
		unavailable: "checkout parent missing or not a directory",
	} {
		row := lifecycleRow(t, preview, "worktrees", "path", candidate)
		lifecycleCheck(t, row["reason"] == expected, "stale registration was misclassified: %v", row)
	}

	row := lifecycleRow(t, f.call("prune", "--worktree", path), "worktrees", "path", path)
	lifecycleCheck(t, row["action"] == "remove-registration", "targeted stale registration preview: %v", row)
	lifecycleCheck(t, strings.Contains(f.git("worktree", "list", "--porcelain"), "worktree "+path), "dry run removed the registration")

	row = lifecycleRow(t, f.call("prune", "--worktree", path, "--apply"), "worktrees", "path", path)
	lifecycleCheck(t, row["outcome"] == "removed", "stale registration not removed: %v", row)
	f.git("show-ref", "--verify", "refs/heads/stale")

	archives, err := filepath.Glob(filepath.Join(f.repo, ".git", "worktree-policy", "archived-worktree-registrations", "*", filepath.Base(gitdir)))
	if err != nil {
		t.Fatal(err)
	}

	lifecycleCheck(t, len(archives) == 1, "expected one recoverable Git admin directory: %v", archives)
	lifecycleCheck(t, f.exists(filepath.Join(archives[0], "index")), "archiving the Git registration lost its index")

	remaining := f.git("worktree", "list", "--porcelain")
	for _, candidate := range []string{locked, detached, protected, unavailable, staged} {
		lifecycleCheck(t, strings.Contains(remaining, "worktree "+candidate), "lost protected registration: %s", candidate)
	}

	forced := f.call("prune", "--force", "-a", "0")
	for _, candidate := range []string{locked, detached, protected, unavailable, staged} {
		row := lifecycleRow(t, forced, "worktrees", "path", candidate)
		lifecycleCheck(t, row["action"] == "remove-registration", "force retained stale registration: %v", row)
	}

	lifecycleCheck(t, f.git("worktree", "list", "--porcelain") == remaining, "force preview changed registrations")
	targeted := lifecycleRow(t, f.call("prune", "--force", "-a", "0", "--worktree", unavailable, "--apply"), "worktrees", "path", unavailable)
	lifecycleCheck(t, targeted["outcome"] == "removed", "force retained missing parent: %v", targeted)

	applied := f.call("prune", "--force", "-a", "0", "--apply")
	for _, candidate := range []string{locked, detached, protected, staged} {
		row := lifecycleRow(t, applied, "worktrees", "path", candidate)
		lifecycleCheck(t, row["outcome"] == "removed", "force failed stale registration removal: %v", row)
	}

	lifecycleCheck(t, f.exists(f.repo) && !strings.Contains(f.git("worktree", "list", "--porcelain"), "worktree "+protected), "force did not preserve primary or reconcile registration")
}

func TestForcePruneMinimumHeadAge(t *testing.T) {
	f := newFixture(t)
	delete(f.env, "WORKTREE_CLEANUP_AGE_HOURS")

	oldDate := time.Now().Add(-48 * time.Hour).Format(time.RFC3339)
	f.env["GIT_AUTHOR_DATE"], f.env["GIT_COMMITTER_DATE"] = oldDate, oldDate
	lifecycleInit(f)
	f.run(f.binary, "policy", "refresh")
	old := f.git("rev-parse", "HEAD")
	recentDate := time.Now().Add(-time.Hour).Format(time.RFC3339)
	f.env["GIT_AUTHOR_DATE"], f.env["GIT_COMMITTER_DATE"] = recentDate, recentDate
	f.git("commit", "--allow-empty", "-qm", "recent")
	recent := f.git("rev-parse", "HEAD")

	oldLive := filepath.Join(f.root, "old-live")
	oldStale := filepath.Join(f.root, "old-stale")
	recentLive := filepath.Join(f.root, "recent-live")
	recentStale := filepath.Join(f.root, "recent-stale")

	for path, head := range map[string]string{oldLive: old, oldStale: old, recentLive: recent, recentStale: recent} {
		f.git("worktree", "add", "--detach", path, head)
		f.git("worktree", "lock", path)
	}

	cleanupRemove(t, oldStale)
	cleanupRemove(t, recentStale)
	f.write(filepath.Join(oldLive, "dirty"), "discard only if old enough")

	for _, args := range [][]string{
		{"prune", "--force"},
		{"prune", "--force", "--all"},
		{"prune", "--force", "-a", "24", "--accept-recent"},
	} {
		rows := cleanupRows(t, f.call(args...))
		for path, action := range map[string]string{oldLive: "force-remove", oldStale: "remove-registration", recentLive: "skip", recentStale: "skip"} {
			cleanupRequire(t, rows[path]["action"] == action, "wrong force age decision for %s: %v", path, rows[path])

			if action == "skip" {
				cleanupRequire(t, rows[path]["reason"] == "too new", "wrong age reason: %v", rows[path])
			}
		}
	}

	f.env["WORKTREE_CLEANUP_AGE_HOURS"] = "72"
	for _, args := range [][]string{
		{"prune", "--force"},
		{"prune", "--force", "-a", "72"},
	} {
		rows := cleanupRows(t, f.call(args...))
		for _, path := range []string{oldLive, oldStale, recentLive, recentStale} {
			cleanupRequire(t, rows[path]["reason"] == "too new", "minimum age not respected: %v", rows[path])
		}
	}

	// Explicit age overrides the environment; apply leaves recent registrations.
	rows := cleanupRows(t, f.call("prune", "--force", "-a", "24", "--apply"))
	for _, path := range []string{oldLive, oldStale} {
		cleanupRequire(t, rows[path]["outcome"] == "removed", "old registration not removed: %v", rows[path])
	}

	for _, path := range []string{recentLive, recentStale} {
		cleanupRequire(t, rows[path]["outcome"] == "not_attempted" && strings.Contains(f.git("worktree", "list", "--porcelain"), "worktree "+path), "recent registration removed: %v", rows[path])
	}

	// A zero threshold is the intentional bypass, including stale registrations.
	rows = cleanupRows(t, f.call("prune", "--force", "-a", "0", "--apply"))
	for _, path := range []string{recentLive, recentStale} {
		cleanupRequire(t, rows[path]["outcome"] == "removed", "explicit age bypass failed: %v", rows[path])
	}
}

func TestForcePruneUnknownAndRecheckedHeadAge(t *testing.T) {
	for _, stale := range []bool{false, true} {
		for _, failure := range []string{"unknown", "locked-unknown", "locked-recent"} {
			t.Run(strconv.FormatBool(stale)+"/"+failure, func(t *testing.T) {
				f := newFixture(t)
				delete(f.env, "WORKTREE_CLEANUP_AGE_HOURS")

				oldDate := time.Now().Add(-48 * time.Hour).Format(time.RFC3339)
				f.env["GIT_AUTHOR_DATE"], f.env["GIT_COMMITTER_DATE"] = oldDate, oldDate
				lifecycleInit(f)
				path := filepath.Join(f.root, "candidate")
				f.git("worktree", "add", "--detach", path)
				head := f.gitAt(path, "rev-parse", "HEAD")

				// A replacement ref forces the native age lookup even for the
				// parallel preview inventory. The registered HEAD stays unchanged.
				f.git("commit", "--allow-empty", "-qm", "replacement")
				f.git("replace", head, f.git("rev-parse", "HEAD"))

				if stale {
					cleanupRemove(t, path)
				}

				wrappers := filepath.Join(f.root, "age-tools")
				counter := filepath.Join(f.root, "locked-age-count")
				f.mkdir(wrappers)
				f.env["AGE_FAILURE"] = failure
				lifecycleExecutable(f, filepath.Join(wrappers, "git"), "#!/bin/sh\n"+
					"if [ \"$3 $4 $5\" = 'log -1 --format=%ct' ] && [ \"$6\" = "+lifecycleQuote(head)+" ]; then\n"+
					"  [ \"$AGE_FAILURE\" != unknown ] || exit 1\n"+
					"  if [ -n \"$WORKTREE_MANAGER_STALE_CANDIDATES\" ]; then\n"+
					"    n=0; [ ! -f "+lifecycleQuote(counter)+" ] || n=$(cat "+lifecycleQuote(counter)+")\n"+
					"    n=$((n+1)); printf '%s\\n' \"$n\" > "+lifecycleQuote(counter)+"\n"+
					"    if [ \"$n\" -ge 2 ]; then\n"+
					"      [ \"$AGE_FAILURE\" != locked-unknown ] || exit 1\n"+
					"      date +%s; exit 0\n"+
					"    fi\n"+
					"  fi\n"+
					"fi\nexec "+lifecycleQuote(f.gitBinary)+" \"$@\"\n")
				f.env["PATH"] = wrappers + string(os.PathListSeparator) + f.env["PATH"]

				args := []string{"prune", "--force", "--worktree", path, "--json"}
				if failure != "unknown" {
					args = append(args, "--apply")
				}

				failed := f.fail(append([]string{f.binary}, args...)...)
				report := lifecycleObject(t, lifecycleJSON(t, failed.stdout)["result"])

				row := lifecycleRow(t, report, "worktrees", "path", path)

				if failure == "unknown" {
					cleanupRequire(t, row["action"] == "skip" && row["reason"] == "HEAD age unavailable", "unknown HEAD age was not retained: %v", row)
				} else {
					cleanupRequire(t, row["outcome"] == "retained" && strings.TrimSpace(f.read(counter)) == "2", "locked final age recheck did not retain registration: %v (%+v)", row, failed)
				}

				cleanupRequire(t, strings.Contains(f.git("worktree", "list", "--porcelain"), "worktree "+path) && f.exists(path) != stale, "age failure removed the registration or files")

				// Neither missing history nor changed age evidence vetoes -a 0.
				f.env["AGE_FAILURE"] = "unknown"
				row = lifecycleRow(t, f.call("prune", "--force", "-a", "0", "--worktree", path, "--apply"), "worktrees", "path", path)
				cleanupRequire(t, row["outcome"] == "removed", "explicit age bypass failed: %v", row)
			})
		}
	}
}

func TestPruneStaleRegistrationRetainsReappearingCheckout(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)

	path := filepath.Join(f.root, "temporarily-absent")
	hidden := filepath.Join(f.root, "hidden")
	f.git("worktree", "add", "-qb", "temporarily-absent", path)

	if err := os.Rename(path, hidden); err != nil {
		t.Fatal(err)
	}

	wrappers := filepath.Join(f.root, "stale-probe")
	f.mkdir(wrappers)
	counter := filepath.Join(f.root, "activity-count")
	probe := "#!/bin/sh\nn=0\n" +
		"[ ! -f " + lifecycleQuote(counter) + " ] || n=$(cat " + lifecycleQuote(counter) + ")\n" +
		"n=$((n+1))\nprintf '%s\\n' \"$n\" > " + lifecycleQuote(counter) + "\n" +
		"if [ \"$n\" -eq 2 ]; then mv " + lifecycleQuote(hidden) + " " + lifecycleQuote(path) + "; fi\nexit 0\n"
	lifecycleExecutable(f, filepath.Join(wrappers, "lsof"), probe)
	f.env["PATH"] = wrappers + string(os.PathListSeparator) + f.env["PATH"]
	row := lifecycleRow(t, f.call("prune", "-a", "0", "--apply"), "worktrees", "path", path)
	lifecycleCheck(t, row["action"] == "remove-registration" && row["outcome"] == "retained" && f.exists(path),
		"a stale preview was reused to remove a returned checkout: %v", row)
}

func TestPruneAllLivePreflight(t *testing.T) {
	testPruneLivePreflight(t, true)
}

func TestPruneSingleRepositoryLivePreflight(t *testing.T) {
	testPruneLivePreflight(t, false)
}

func testPruneLivePreflight(t *testing.T, all bool) {
	t.Helper()
	f := newFixture(t)
	lifecycleInit(f)

	other := f.repo
	if all {
		other = filepath.Join(f.root, "other")
		f.project(other, "main")
	}

	slow := filepath.Join(f.root, "slow-checkout")
	fast := filepath.Join(f.root, "fast-checkout")
	f.git("worktree", "add", "--detach", slow)
	f.gitAt(other, "worktree", "add", "--detach", fast)
	f.run(f.binary, "policy", "refresh")

	registered := f.execute(other, f.binary, "policy", "refresh")
	cleanupRequire(t, registered.code == 0, "register second repository: %+v", registered)

	// Hold a real native probe open until the terminal has displayed both
	// pending rows and the other repository's completed metadata.
	wrappers := filepath.Join(f.root, "probe-tools")
	entered := filepath.Join(f.root, "slow-entered")
	release := filepath.Join(f.root, "slow-release")

	lifecycleExecutable(f, filepath.Join(wrappers, "git"), `#!/bin/sh
if [ "$1" = -C ] && [ "$2" = `+lifecycleQuote(slow)+` ] &&
   [ "$3" = rev-parse ] && [ "$4" = --path-format=absolute ]; then
    : > `+lifecycleQuote(entered)+`
    count=0
    while [ ! -e `+lifecycleQuote(release)+` ]; do
        count=$((count+1))
        [ "$count" -lt 3000 ] || exit 9
        sleep .01
    done
fi
exec `+lifecycleQuote(f.gitBinary)+` "$@"
`)
	f.env["PATH"] = wrappers + string(os.PathListSeparator) + f.env["PATH"]
	f.env["TERM"] = "xterm"
	f.env["GOMAXPROCS"] = "4"

	script, err := exec.LookPath("script")
	if err != nil {
		t.Fatal(err)
	}

	command := `stty cols 120 rows 30 && exec "$WORKTREE_BINARY" prune -a 0`
	if all {
		command += " --all"
	}

	logPath := filepath.Join(f.root, "all-preflight.log")
	args := []string{"-q", filepath.Join(f.root, "typescript"), "/bin/sh", "-c", command}

	if runtime.GOOS == "linux" {
		args = []string{"-q", "-e", "-c", command, filepath.Join(f.root, "typescript")}
	}

	//nolint:gosec // rationale: Capture the PTY in this test's private fixture directory.
	output, err := os.Create(logPath)
	if err != nil {
		t.Fatal(err)
	}

	defer func() {
		if err := output.Close(); err != nil {
			t.Error(err)
		}
	}()

	//nolint:gosec // rationale: Execute the fixture's native PTY utility with fixed arguments.
	process := exec.CommandContext(t.Context(), script, args...)
	process.Dir = f.repo
	process.Env = cleanupEnv(f.env)
	process.Stdout, process.Stderr = output, output

	if err := process.Start(); err != nil {
		t.Fatal(err)
	}

	defer func() {
		if process.ProcessState == nil {
			if err := os.WriteFile(release, nil, 0o600); err != nil {
				t.Error(err)
			}

			if err := process.Wait(); err != nil {
				t.Error(err)
			}
		}
	}()

	deadline := time.Now().Add(20 * time.Second)

	for {
		progress := f.read(logPath)
		if f.exists(entered) && strings.Contains(progress, "fast-checkout") && strings.Contains(progress, "metadata ready") {
			cleanupContains(t, progress, "Stagehand / prune", "slow-checkout", "fast-checkout", "pending")

			break
		}

		if time.Now().After(deadline) {
			t.Fatalf("registered preflight did not fill rows while slow probe was blocked: %s", progress)
		}

		time.Sleep(20 * time.Millisecond)
	}

	f.write(release, "")

	if err := process.Wait(); err != nil {
		t.Fatalf("registered terminal preview: %v: %s", err, f.read(logPath))
	}

	repositoryCount := "Repositories checked: 1"
	pruneArgs := []string{"prune", "-a", "0"}

	if all {
		repositoryCount = "Repositories checked: 2"

		pruneArgs = append(pruneArgs, "--all")
	}

	cleanupContains(t, f.read(logPath), "Stagehand / prune", repositoryCount, "Complete")

	report := f.call(pruneArgs...)
	rows := cleanupRows(t, report)
	cleanupRequire(t, rows[slow]["action"] == "remove" && rows[fast]["action"] == "remove" &&
		f.exists(slow) && f.exists(fast), "registered preview decisions changed: %v", report)

	// The apply pass uses the same inline terminal and only marks rows removed
	// after Git succeeds. Check the actual checkout paths, not just the log.
	applied := cleanupTerminal(f, f.repo, "live-apply", command+" -y")
	cleanupRequire(t, applied.code == 0, "live apply: %+v", applied)
	cleanupContains(t, applied.stdout, "Stagehand / prune", "Complete", "2 worktree(s) removed.")
	cleanupRequire(t, !f.exists(slow) && !f.exists(fast), "live apply did not remove both checkouts")
}

func TestPruneParallelEligibility(t *testing.T) {
	t.Run("single repository", func(t *testing.T) {
		testPruneParallelEligibility(t, false)
	})
	t.Run("multiple repositories", func(t *testing.T) {
		testPruneParallelEligibility(t, true)
	})
}

func testPruneParallelEligibility(t *testing.T, all bool) {
	t.Helper()
	f := newFixture(t)
	lifecycleInit(f)

	other := f.repo
	if all {
		other = filepath.Join(f.root, "other")
		f.project(other, "main")
	}

	slow := filepath.Join(f.root, "slow-size")
	fast := filepath.Join(f.root, "fast-size")
	f.git("worktree", "add", "--detach", slow)
	f.gitAt(other, "worktree", "add", "--detach", fast)
	f.run(f.binary, "policy", "refresh")

	registered := f.execute(other, f.binary, "policy", "refresh")
	cleanupRequire(t, registered.code == 0, "register second repository: %+v", registered)

	du, err := exec.LookPath("du")
	if err != nil {
		t.Fatal(err)
	}

	// Neither disk usage probe can succeed unless the other has entered.
	// This proves overlap without relying on a particular scheduling order.
	wrappers := filepath.Join(f.root, "size-tools")
	slowEntered := filepath.Join(f.root, "slow-size-entered")
	fastEntered := filepath.Join(f.root, "fast-size-entered")

	lifecycleExecutable(f, filepath.Join(wrappers, "du"), `#!/bin/sh
case "$2" in
    `+lifecycleQuote(slow)+`) : > `+lifecycleQuote(slowEntered)+`; peer=`+lifecycleQuote(fastEntered)+` ;;
    `+lifecycleQuote(fast)+`) : > `+lifecycleQuote(fastEntered)+`; peer=`+lifecycleQuote(slowEntered)+` ;;
    *) exec `+lifecycleQuote(du)+` "$@" ;;
esac
count=0
while [ ! -f "$peer" ]; do
    count=$((count+1))
    [ "$count" -lt 500 ] || exit 9
    sleep .01
done
exec `+lifecycleQuote(du)+` "$@"
`)
	f.env["PATH"] = wrappers + string(os.PathListSeparator) + f.env["PATH"]
	f.env["GOMAXPROCS"] = "4"

	args := []string{"prune", "-a", "0", "--refresh"}
	if all {
		args = append(args, "--all", "--force")
	}

	rows := cleanupRows(t, f.call(args...))

	action := "remove"
	if all {
		action = "force-remove"
	}

	for _, path := range []string{slow, fast} {
		cleanupRequire(t, rows[path]["action"] == action && rows[path]["size_age"] == "fresh",
			"eligible checkout did not complete its concurrent disk probe: %v", rows[path])
	}
}

func TestPruneDiscoveredBatchAndTarget(t *testing.T) {
	f := newFixture(t)
	root := filepath.Join(f.root, "scan")
	first := filepath.Join(root, "first")
	second := filepath.Join(root, "second")

	f.project(first, "main")
	f.project(second, "main")

	target := filepath.Join(f.root, "target checkout")
	unrelated := filepath.Join(f.root, "unrelated checkout")
	other := filepath.Join(f.root, "other checkout")
	f.gitAt(first, "worktree", "add", "--detach", target)
	f.gitAt(first, "worktree", "add", "--detach", unrelated)
	f.gitAt(second, "worktree", "add", "--detach", other)
	f.write(filepath.Join(other, "untracked"), "retain")

	report := f.call("prune", "-a", "0", root)
	rows := cleanupRows(t, report)
	cleanupRequire(t, rows[target]["action"] == "remove" && rows[unrelated]["action"] == "remove" &&
		rows[other]["reason"] == "dirty", "discovered batch decisions: %v", report)

	wrappers := filepath.Join(f.root, "probe-tools")
	probes := filepath.Join(f.root, "unrelated-probes")
	lifecycleExecutable(f, filepath.Join(wrappers, "git"), `#!/bin/sh
if [ "$1" = -C ] && [ "$2" = `+lifecycleQuote(unrelated)+` ]; then
    printf '%s\n' "$3" >> `+lifecycleQuote(probes)+`
fi
exec `+lifecycleQuote(f.gitBinary)+` "$@"
`)
	f.env["PATH"] = wrappers + string(os.PathListSeparator) + f.env["PATH"]
	report = f.call("prune", "--worktree", target, "-a", "0")
	rows = cleanupRows(t, report)
	cleanupRequire(t, len(rows) == 1 && rows[target]["action"] == "remove",
		"target preview included unrelated worktrees: %v", report)

	if f.exists(probes) {
		t.Fatalf("single-target preview probed unrelated checkout: %s", f.read(probes))
	}
}

func TestPruneAllReusesFreshPrimaryInventory(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	f.run(f.binary, "policy", "refresh")

	wrappers := filepath.Join(f.root, "probe-tools")
	probes := filepath.Join(f.root, "base-probes")
	lifecycleExecutable(f, filepath.Join(wrappers, "git"), `#!/bin/sh
if [ "$1" = -C ] && [ "$2" = `+lifecycleQuote(f.repo)+` ]; then
    printf '%s\n' "$3" >> `+lifecycleQuote(probes)+`
fi
exec `+lifecycleQuote(f.gitBinary)+` "$@"
`)
	f.env["PATH"] = wrappers + string(os.PathListSeparator) + f.env["PATH"]

	report := f.call("prune", "--all")
	cleanupRequire(t, reflect.DeepEqual(report["repositories"], []any{f.repo}) && len(lifecycleRows(t, report["worktrees"])) == 0,
		"sole checkout missing from scan: %v", report)

	if f.exists(probes) {
		t.Fatalf("expected in-process base verification for sole checkout, got %q", f.read(probes))
	}

	badBase := f.callFail("prune", "--all", "-b", "missing-base")
	cleanupRequire(t, badBase["errors"] == "1", "invalid base ref ignored: %v", badBase)
	f.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone")
	badRemote := f.callFail("prune", "--all")
	cleanupRequire(t, badRemote["errors"] == "1", "broken origin HEAD masked by local main: %v", badRemote)
	f.git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD")

	// rev-parse alone also resolves a tag literally named refs/heads/main.
	f.git("branch", "-m", "topic")
	f.git("tag", "refs/heads/main")
	noBranch := f.callFail("prune", "--all")
	cleanupRequire(t, noBranch["errors"] == "1", "tag mistaken for local main: %v", noBranch)
	f.git("tag", "-d", "refs/heads/main")
	f.git("branch", "-m", "main")

	// Introduce a registration after loading the registry, before the parallel scan.
	linked := filepath.Join(f.root, "late checkout")
	lifecycleExecutable(f, filepath.Join(wrappers, "lsof"), "#!/bin/sh\n"+
		lifecycleQuote(f.gitBinary)+" -C "+lifecycleQuote(f.repo)+" worktree add -q --detach "+lifecycleQuote(linked)+"\n")
	row := lifecycleRow(t, f.call("prune", "--all"), "worktrees", "path", linked)
	cleanupRequire(t, row["repository"] == f.repo, "new registration missed: %v", row)
}

func TestPruneAllCachesDisplayOnly(t *testing.T) {
	f := newFixture(t)
	f.project(f.repo, "main")
	linked := filepath.Join(f.root, "linked checkout")
	f.git("worktree", "add", "--detach", linked)
	f.run(f.binary, "policy", "refresh")

	other := filepath.Join(f.root, "other")
	f.project(other, "master")
	otherTree := filepath.Join(f.root, "other checkout")
	f.gitAt(other, "worktree", "add", "--detach", otherTree)
	f.gitAt(other, "worktree", "lock", otherTree)

	registered := f.execute(other, f.binary, "policy", "refresh")
	cleanupRequire(t, registered.code == 0, "register second repository: %+v", registered)

	inventory := filepath.Join(f.repo, ".git", "worktree-policy", "inventory.json")

	before, err := os.Stat(inventory)
	if err != nil {
		t.Fatal(err)
	}

	cold := f.call("prune", "--all")
	first := cleanupRows(t, cold)
	cleanupRequire(t, first[linked]["action"] == "remove" && first[linked]["base"] == "origin/main" &&
		first[linked]["size_age"] == "fresh" && first[otherTree]["reason"] == "locked", "unexpected cold scan: %v", cold)

	f.write(filepath.Join(linked, "untracked"), "retain")
	f.gitAt(other, "worktree", "unlock", otherTree)
	f.gitAt(otherTree, "update-index", "--assume-unchanged", ".gitignore")

	warm := f.call("prune", "--all")
	second := cleanupRows(t, warm)
	cleanupRequire(t, reflect.DeepEqual(cold["repositories"], warm["repositories"]) &&
		second[linked]["reason"] == "dirty" && strings.HasPrefix(lifecycleString(t, second[linked], "size_age"), "cached ") &&
		second[otherTree]["reason"] == "hidden index flags", "cached display hid live changes: %v", warm)

	after, err := os.Stat(inventory)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("unchanged inventory was replaced: %v", err)
	}

	refreshed := cleanupRows(t, f.call("prune", "--all", "--refresh"))
	cleanupRequire(t, refreshed[linked]["size_age"] == "fresh", "refresh reused old display: %v", refreshed)
}

func TestPruneAllRespectsReplacementCommit(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	linked := filepath.Join(f.root, "linked")
	f.git("worktree", "add", "--detach", linked)
	f.run(f.binary, "policy", "refresh")

	delete(f.env, "GIT_COMMITTER_DATE")
	recent := f.git("commit-tree", "HEAD^{tree}", "-m", "recent replacement")
	f.git("replace", "HEAD", recent)
	f.git("pack-refs", "--all")

	row := cleanupRows(t, f.call("prune", "--all"))[linked]
	cleanupRequire(t, row["reason"] == "too new", "ignored Git replacement: %v", row)
}

func TestPruneAllRejectsMalformedMetadata(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	linked := filepath.Join(f.root, "linked")
	f.git("worktree", "add", "--detach", linked)
	f.run(f.binary, "policy", "refresh")

	admin := f.gitAt(linked, "rev-parse", "--absolute-git-dir")
	f.write(filepath.Join(admin, "locked"), "invalid\x00reason")
	report := f.callFail("prune", "--all")
	cleanupRequire(t, report["errors"] == "1" && report["complete"] == false, "malformed metadata accepted: %v", report)
}

func TestPruneAllDetectsStatFormat(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	linked := filepath.Join(f.root, "linked")
	f.git("worktree", "add", "--detach", linked)
	f.run(f.binary, "policy", "refresh")

	// macOS can have either BSD stat or Homebrew GNU stat first on PATH.
	wrappers := filepath.Join(f.root, "tools")
	f.env["PATH"] = wrappers + string(os.PathListSeparator) + f.env["PATH"]
	f.env["OSTYPE"] = "darwin"

	for _, flag := range []string{"-c", "-f"} {
		lifecycleExecutable(f, filepath.Join(wrappers, "stat"), "#!/bin/sh\n"+
			"[ \"$2\" = "+flag+" ] || exit 1\necho 1:2:3\n")
		f.call("prune", "--all", "--refresh")
		row := cleanupRows(t, f.call("prune", "--all"))[linked]
		cleanupRequire(t, strings.HasPrefix(lifecycleString(t, row, "size_age"), "cached "), "stat %s cache miss: %v", flag, row)
	}
}

func TestPruneAllRechecksUnderLock(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	linked := filepath.Join(f.root, "checkout")
	f.git("worktree", "add", "--detach", linked)
	f.run(f.binary, "policy", "refresh")

	wrappers := filepath.Join(f.root, "tools")
	marker := filepath.Join(f.root, "preview")
	// Add a lock between the parallel preview and the locked apply scan.
	lifecycleExecutable(f, filepath.Join(wrappers, "lsof"), "#!/bin/sh\n"+
		"if [ -e "+lifecycleQuote(marker)+" ]; then "+lifecycleQuote(f.gitBinary)+" -C "+lifecycleQuote(f.repo)+" worktree lock "+lifecycleQuote(linked)+"; else touch "+lifecycleQuote(marker)+"; fi\n")
	f.env["PATH"] = wrappers + string(os.PathListSeparator) + f.env["PATH"]

	row := lifecycleRow(t, f.call("prune", "--all", "--apply"), "worktrees", "path", linked)
	cleanupRequire(t, row["action"] == "remove" && row["outcome"] == "retained" && f.exists(linked),
		"apply reused a preview after lock change: %v", row)
}

func TestPruneMissingRepositoryProgress(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	f.run(f.binary, "policy", "refresh")

	// A surviving checkout keeps this registry entry out of temporary archival.
	gone := filepath.Join(f.root, "gone project")
	linked := filepath.Join(f.root, "surviving checkout")
	f.project(gone, "main")
	f.gitAt(gone, "worktree", "add", "--detach", linked)
	f.env["discovery_file"] = filepath.Join(f.root, "unrelated-list")
	f.write(f.env["discovery_file"], gone+"\x00")
	single := f.call("prune")
	cleanupRequire(t, reflect.DeepEqual(single["repositories"], []any{f.repo}), "inherited environment expanded prune scope: %v", single)

	fresh := f.execute(gone, f.binary, "policy", "refresh")
	cleanupRequire(t, fresh.code == 0, "register second repository: %v", fresh)
	cleanupRemove(t, gone)

	preview := f.run(f.binary, "prune", "--all")
	cleanupContains(t, preview.stdout, "Repositories checked: 1", "Missing repositories skipped: 1")
	cleanupRequire(t, preview.stderr == "" && !strings.Contains(preview.stdout, gone), "missing repository leaked into diagnostics or table: %+v", preview)

	f.env["TERM"] = "xterm"
	delete(f.env, "NO_COLOR")

	const command = `exec "$WORKTREE_BINARY" prune --all >/dev/null`

	colored := cleanupTerminal(f, f.repo, "discovery", command)
	cleanupRequire(t, colored.code == 0 && colored.stderr == "", "terminal discovery failed: %+v", colored)
	cleanupContains(t, colored.stdout, "Discovering repositories 2/2 [", "\x1b[36m█", "\x1b[33m▒", "1 missing", "Scanning repositories 1/1 [")
	cleanupRequire(t, !strings.Contains(colored.stdout, "stagehand:"), "unexpected inventory diagnostic: %q", colored.stdout)

	f.env["NO_COLOR"] = "1"
	plain := cleanupTerminal(f, f.repo, "plain-discovery", command)
	cleanupContains(t, plain.stdout, "█▒", "1 missing", "0 worktrees")
	cleanupRequire(t, !strings.Contains(plain.stdout, "\x1b[3"), "NO_COLOR ignored: %q", plain.stdout)

	narrow := cleanupTerminal(f, f.repo, "narrow", "stty cols 24 rows 10 && "+command)
	cleanupContains(t, narrow.stdout, "Scan 1/1 [█", "Find 2/2 [█")

	common := filepath.Join(gone, ".git")

	for _, args := range [][]string{{"prune", "--all"}, {"prune", "--all", "--apply"}} {
		report := f.call(args...)
		cleanupRequire(t, report["complete"] == true && report["errors"] == "0" &&
			reflect.DeepEqual(report["missing_repositories"], []any{common}) &&
			reflect.DeepEqual(report["repositories"], []any{f.repo}) && len(lifecycleRows(t, report["worktrees"])) == 0,
			"%v lost a missing path or counted it as an error: %v", args, report)
	}

	f.mkdir(common)
	broken := f.fail(f.binary, "prune", "--all")
	cleanupContains(t, broken.stdout, "invalid repository")
	cleanupContains(t, broken.stderr, "stagehand:")
	cleanupRequire(t, f.exists(linked) && !strings.Contains(broken.stdout, "Missing repositories skipped"), "damaged repository treated as missing: %+v", broken)
}

func TestPruneArchivesMissingTemporaryRepository(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	gone := filepath.Join(f.root, "disposable-project")
	f.project(gone, "main")

	fresh := f.execute(gone, f.binary, "policy", "refresh")
	lifecycleCheck(t, fresh.code == 0, "could not register fixture repository: %v", fresh)

	if err := os.RemoveAll(gone); err != nil {
		t.Fatal(err)
	}

	common := filepath.Join(gone, ".git")

	f.call("limits", "--global", "--max-worktrees", "64")

	preview := lifecycleRow(t, f.call("prune", "--all"), "stale_repositories", "common_gitdir", common)
	lifecycleCheck(t, preview["action"] == "archive-registration" && preview["outcome"] == "eligible",
		"missing temporary repository was not reported: %v", preview)

	applied := lifecycleRow(t, f.call("prune", "--all", "--apply"), "stale_repositories", "common_gitdir", common)
	lifecycleCheck(t, applied["outcome"] == "archived", "apply did not archive the registry record: %v", applied)

	archive := lifecycleString(t, applied, "archive_path")
	lifecycleCheck(t, f.exists(archive) && strings.Contains(f.read(archive), common), "registry backup is missing: %s", archive)
	f.run(f.binary, "policy", "preflight")
}

func TestStatusReconcilesMissingRegistrations(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	policySymlink(t, f.repo, filepath.Join(f.home, "src"))

	goneRepo := filepath.Join(f.root, "gone-repository")
	f.project(goneRepo, "main")
	fresh := f.execute(goneRepo, f.binary, "policy", "refresh")
	lifecycleCheck(t, fresh.code == 0, "could not register fixture repository: %v", fresh)

	if err := os.RemoveAll(goneRepo); err != nil {
		t.Fatal(err)
	}

	goneTree := filepath.Join(f.root, "gone-tree")
	f.git("worktree", "add", "-qb", "gone-tree", goneTree)

	if err := os.RemoveAll(goneTree); err != nil {
		t.Fatal(err)
	}

	locked := filepath.Join(f.root, "locked-tree")
	f.git("worktree", "add", "-qb", "locked-tree", locked)
	f.git("worktree", "lock", locked)

	if err := os.RemoveAll(locked); err != nil {
		t.Fatal(err)
	}

	active := filepath.Join(f.root, "active-deleted-tree")
	f.git("worktree", "add", "-qb", "active-deleted-tree", active)

	if err := os.RemoveAll(active); err != nil {
		t.Fatal(err)
	}

	wrappers := filepath.Join(f.root, "discovery-tools")
	f.mkdir(wrappers)
	lifecycleExecutable(f, filepath.Join(wrappers, "lsof"), "#!/bin/sh\nprintf '%s\\n' "+lifecycleQuote("n"+active+" (deleted)")+"\n")
	f.env["PATH"] = wrappers + string(os.PathListSeparator) + f.env["PATH"]

	live := filepath.Join(f.root, "live-tree")
	f.git("worktree", "add", "-qb", "live-tree", live)
	f.write(filepath.Join(live, "local"), "local work")

	f.call("limits", "--global", "--max-worktrees", "64")

	report := policyJSON(t, policyRun(f, f.repo, false, nil, "status", "--all").stdout)
	repo := lifecycleRow(t, report, "stale_repositories", "common_gitdir", filepath.Join(goneRepo, ".git"))
	tree := lifecycleRow(t, report, "stale_worktrees", "path", goneTree)
	lifecycleCheck(t, f.exists(lifecycleString(t, repo, "archive_path")), "missing repository record backup: %v", repo)
	lifecycleCheck(t, f.exists(filepath.Join(lifecycleString(t, tree, "archive_path"), "index")), "missing Git admin backup: %v", tree)

	f.git("show-ref", "--verify", "refs/heads/gone-tree")
	inventory := f.git("worktree", "list", "--porcelain")
	lifecycleCheck(t, !strings.Contains(inventory, "worktree "+goneTree) && strings.Contains(inventory, "worktree "+locked) && strings.Contains(inventory, "worktree "+active),
		"missing registrations were reconciled incorrectly: %q", inventory)
	lifecycleCheck(t, f.read(filepath.Join(live, "local")) == "local work", "discovery changed live checkout files")
	f.run(f.binary, "policy", "preflight")

	again := policyJSON(t, policyRun(f, f.repo, false, nil, "status", "--all").stdout)
	lifecycleCheck(t, len(lifecycleRows(t, again["stale_repositories"])) == 0 && len(lifecycleRows(t, again["stale_worktrees"])) == 0,
		"status reported archives a second time: %v", again)
}
