//go:build integration

package acceptance

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func lifecycleCheck(t *testing.T, condition bool, message string, args ...any) {
	t.Helper()

	if !condition {
		t.Fatalf(message, args...)
	}
}

func lifecycleJSON(t *testing.T, data string) map[string]any {
	t.Helper()

	var value map[string]any
	if err := json.Unmarshal([]byte(data), &value); err != nil {
		t.Fatalf("invalid JSON %q: %v", data, err)
	}

	return value
}

func lifecycleObject(t *testing.T, value any) map[string]any {
	t.Helper()

	object, ok := value.(map[string]any)
	if !ok {
		t.Fatalf("expected object, got %T: %v", value, value)
	}

	return object
}

func lifecycleRows(t *testing.T, value any) []any {
	t.Helper()

	rows, ok := value.([]any)
	if !ok {
		t.Fatalf("expected rows, got %T: %v", value, value)
	}

	return rows
}

func lifecycleRow(t *testing.T, report map[string]any, collection, key string, value any) map[string]any {
	t.Helper()

	for _, item := range lifecycleRows(t, report[collection]) {
		row := lifecycleObject(t, item)
		if row[key] == value {
			return row
		}
	}

	t.Fatalf("missing %s row %s=%v in %v", collection, key, value, report)

	return nil
}

func lifecycleKeys(t *testing.T, object map[string]any, keys ...string) {
	t.Helper()
	lifecycleCheck(t, len(object) == len(keys), "unexpected keys: %v; want %v", object, keys)

	for _, key := range keys {
		_, exists := object[key]
		lifecycleCheck(t, exists, "missing %s in %v", key, object)
	}
}

func lifecycleString(t *testing.T, object map[string]any, key string) string {
	t.Helper()

	value, ok := object[key].(string)
	if !ok {
		t.Fatalf("%s is not a string: %v", key, object)
	}

	return value
}

func lifecycleInit(f *fixture) {
	f.git("init", "-q", "--initial-branch=main")
	f.write(filepath.Join(f.repo, ".gitignore"), ".worktrees/\nnode_modules/\n")
	f.write(filepath.Join(f.repo, "tracked"), "preserve branches\n")
	f.git("add", ".")
	f.git("commit", "-qm", "initial")
}

func lifecycleExecutable(f *fixture, path, content string) {
	f.t.Helper()
	f.write(path, content)

	//nolint:gosec // rationale: This executable shell fixture is owned by the test under t.TempDir.
	if err := os.Chmod(path, 0o755); err != nil {
		f.t.Fatal(err)
	}
}

func lifecycleRemove(f *fixture, path string) {
	f.t.Helper()

	if err := os.Remove(path); err != nil {
		f.t.Fatal(err)
	}
}

func lifecycleQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\"'\"'") + "'"
}

func TestLifecycleAllocationRejections(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)

	before := f.git("for-each-ref", "--format=%(refname)")
	for _, slug := range []string{"../escape", "Codex", "", strings.Repeat("a", 49)} {
		failure := f.fail(f.binary, "create", "--agent", slug, "--json")
		errorObject := lifecycleObject(t, lifecycleJSON(t, failure.stdout)["error"])
		lifecycleCheck(t, errorObject["code"] == "invalid_arguments", "unexpected error: %v", errorObject)
	}

	f.write(filepath.Join(f.repo, ".gitignore"), "node_modules/\n")
	lifecycleCheck(t, strings.Contains(f.fail(f.binary, "create", "--agent", "codex").stderr, "must be ignored"), "unignored destination was not rejected")
	f.write(filepath.Join(f.repo, ".gitignore"), ".worktrees/\nnode_modules/\n")
	outside := filepath.Join(f.root, "outside")
	f.mkdir(outside)

	if err := os.Symlink(outside, filepath.Join(f.repo, ".worktrees")); err != nil {
		t.Fatal(err)
	}

	lifecycleCheck(t, strings.Contains(f.fail(f.binary, "create", "--agent", "codex").stderr, "symlink"), "symlink destination was not rejected")

	entries, err := os.ReadDir(outside)
	if err != nil {
		t.Fatal(err)
	}

	lifecycleCheck(t, len(entries) == 0, "symlink rejection changed destination: %v", entries)
	lifecycleRemove(f, filepath.Join(f.repo, ".worktrees"))
	lifecycleCheck(t, f.git("for-each-ref", "--format=%(refname)") == before, "rejected allocations changed refs")
	records := filepath.Join(f.env["XDG_STATE_HOME"], "worktree-manager", "tasks")
	lifecycleCheck(t, !f.exists(records), "rejected allocations left task records")
	f.git("branch", "worktree")
	lifecycleCheck(t, strings.Contains(f.fail(f.binary, "create", "--agent", "codex").stderr, "namespace conflicts"), "branch namespace collision was not rejected")
	lifecycleCheck(t, !f.exists(records), "namespace rejection left task records")
	f.git("branch", "-d", "worktree")
	manual := f.call("create")
	lifecycleCheck(t, manual["agent"] == "manual" && manual["created_at"] != nil && manual["gitdir"] != nil, "manual response was compacted: %v", manual)
	f.call("finish", lifecycleString(t, manual, "path"))
}

func TestCallerResponses(t *testing.T) {
	for _, test := range []struct {
		name, agent, owner string
		env                map[string]string
	}{
		{"codex thread", "codex", "calling-agent-id", map[string]string{"CODEX_THREAD_ID": "calling-agent-id"}},
		{"codex session", "codex", "calling-agent-id", map[string]string{"CODEX_SESSION_ID": "calling-agent-id"}},
		{"claude session", "claude", "calling-agent-id", map[string]string{"CLAUDE_CODE_SESSION_ID": "calling-agent-id", "CLAUDECODE": "1"}},
		{"claude marker", "claude", "", map[string]string{"CLAUDECODE": "1"}},
		{"pi session", "pi", "calling-agent-id", map[string]string{"PI_SESSION_ID": "calling-agent-id", "PI_CODING_AGENT": "true", "AI_AGENT": "pi"}},
		{"pi marker", "pi", "", map[string]string{"PI_CODING_AGENT": "true"}},
		{"gemini marker", "gemini", "", map[string]string{"GEMINI_CLI": "1"}},
		{"opencode session", "opencode", "calling-agent-id", map[string]string{"OPENCODE_SESSION_ID": "calling-agent-id", "OPENCODE": "1", "AI_AGENT": "opencode"}},
		{"opencode marker", "opencode", "", map[string]string{"OPENCODE": "1"}},
		{"custom identity", "custom", "calling-agent-id", map[string]string{"WORKTREE_AGENT": "custom", "WORKTREE_OWNER_ID": "calling-agent-id"}},
		{"generic marker", "custom", "", map[string]string{"AI_AGENT": "custom"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newFixture(t)
			lifecycleInit(f)

			for name, value := range test.env {
				f.env[name] = value
			}

			for _, outputFlags := range [][]string{nil, {"--json"}, {"--verbose"}} {
				args := append([]string{f.binary, "create"}, outputFlags...)
				response := lifecycleJSON(t, f.run(args...).stdout)
				lifecycleKeys(t, response, "command", "result", "schema_version")
				lifecycleCheck(t, response["command"] == "create" && response["schema_version"] == float64(1), "unexpected envelope: %v", response)
				agentTask := lifecycleObject(t, response["result"])
				lifecycleCheck(t, agentTask["agent"] == test.agent, "agent mismatch: %v", agentTask)

				owner := ""
				if agentTask["owner_id"] != nil {
					owner = lifecycleString(t, agentTask, "owner_id")
				}

				lifecycleCheck(t, owner == test.owner, "owner mismatch: %v", agentTask)

				compactKeys := []string{"path", "branch", "state", "agent"}
				if test.owner != "" {
					compactKeys = append(compactKeys, "owner_id")
				}

				if len(outputFlags) != 0 && outputFlags[0] == "--verbose" {
					for _, key := range []string{"agent", "common_gitdir", "gitdir", "created_at"} {
						lifecycleCheck(t, agentTask[key] != nil, "verbose response missing %s: %v", key, agentTask)
					}
				} else {
					lifecycleKeys(t, agentTask, compactKeys...)
				}

				path := lifecycleString(t, agentTask, "path")
				lifecycleCheck(t, f.exists(path) && agentTask["state"] == "active", "creation did not confirm checkout: %v", agentTask)

				finished := f.call("finish", path)
				lifecycleKeys(t, finished, compactKeys...)
				lifecycleCheck(t, finished["state"] == "removed" && !f.exists(path), "checkout survived finish: %v", finished)
			}

			for _, explicit := range [][2]string{{"pi", "launcher-owner"}, {"codex", ""}} {
				created := f.call("create", "--agent", explicit[0], "--owner-id", explicit[1])
				owner, present := created["owner_id"].(string)
				lifecycleCheck(t, created["agent"] == explicit[0] && owner == explicit[1] && present == (explicit[1] != ""), "explicit identity not retained: %v", created)

				if explicit[1] != "" {
					f.fail(f.binary, "finish", lifecycleString(t, created, "path"))
				}
			}

			for _, args := range [][]string{{"create", "--agent", "../escape"}, {"create", "--", "--verbose"}, {"finish", "--", "--verbose"}, {"finish", "a", "b"}} {
				failure := f.fail(append([]string{f.binary}, args...)...)
				errorObject := lifecycleObject(t, lifecycleJSON(t, failure.stdout)["error"])
				lifecycleCheck(t, errorObject["code"] == "invalid_arguments", "invalid input lost error envelope: %v", errorObject)
			}

			opaque := f.call("create", "--owner-id", "--verbose")
			lifecycleCheck(t, opaque["owner_id"] == "--verbose" && opaque["gitdir"] == nil, "opaque owner was parsed as flag: %v", opaque)
			f.fail(f.binary, "finish", lifecycleString(t, opaque, "path"))
		})
	}
}

func TestAgentStatusAndOwnerLookup(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	f.env["PI_SESSION_ID"] = "lead-session"

	created := f.call("create", "--owner-id", "allocation-owner", "--verbose")
	status := f.decodeResult(f.run(f.binary, "status"))
	lifecycleRow(t, status, "tasks", "id", created["id"])

	registry := filepath.Join(f.env["XDG_STATE_HOME"], "git-worktree-policy", "repositories")
	f.write(filepath.Join(registry, "unavailable.json"), `{"common_gitdir":"/missing-worktree-manager-test-repository"}`)
	global := f.decodeResult(f.fail(f.binary, "status"))
	lifecycleCheck(t, global["complete"] == false, "global status hid unavailable repository: %v", global)

	scoped := f.decodeResult(f.run(f.binary, "status", "--owner-id", "allocation-owner"))
	row := lifecycleRow(t, scoped, "tasks", "id", created["id"])
	lifecycleCheck(t, scoped["complete"] == true && row["observation"] == "available", "owner status did not confirm checkout: %v", scoped)

	absent := f.decodeResult(f.run(f.binary, "status", "--owner-id", "another-allocation"))
	lifecycleCheck(t, absent["complete"] == true && len(lifecycleRows(t, absent["tasks"])) == 0, "owner status did not confirm the empty result: %v", absent)

	path := lifecycleString(t, created, "path")
	if err := os.Rename(path, path+"-offline"); err != nil {
		t.Fatal(err)
	}

	unknown := f.decodeResult(f.fail(f.binary, "status", "--owner-id", "allocation-owner"))
	row = lifecycleRow(t, unknown, "tasks", "id", created["id"])
	lifecycleCheck(t, unknown["complete"] == false && row["observation"] == "identity_unverified" && row["observation_error"] != nil, "owner status treated an unreadable registration as absent: %v", unknown)

	f.mkdir(path)
	enclosing := f.decodeResult(f.fail(f.binary, "status", "--owner-id", "allocation-owner"))
	row = lifecycleRow(t, enclosing, "tasks", "id", created["id"])
	lifecycleCheck(t, enclosing["complete"] == false && row["observation"] == "identity_unverified", "owner status trusted the enclosing Git directory: %v", enclosing)

	bad := f.fail(f.binary, "status", "--owner-id=")
	problem := lifecycleObject(t, lifecycleJSON(t, bad.stdout)["error"])
	lifecycleCheck(t, bad.code == 2 && problem["code"] == "invalid_arguments", "invalid owner lost its error envelope: %v", bad)

	delete(f.env, "PI_SESSION_ID")
	human := f.fail(f.binary, "status", "--owner-id", "allocation-owner").stdout
	lifecycleCheck(t, strings.Contains(human, "identity_unverified") && strings.Contains(human, "allocation-owner"), "human status hid the unknown checkout: %s", human)

	empty := f.run(f.binary, "status", "--owner-id", "another-allocation").stdout
	lifecycleCheck(t, strings.Contains(empty, "No recorded tasks") && strings.Contains(empty, "another-allocation"), "human status did not explain the empty result: %s", empty)
}

func TestOwnerStatusDuringCreation(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)

	created := f.call("create", "--owner-id", "pending-owner")
	id := lifecycleString(t, created, "id")
	path := lifecycleString(t, created, "path")

	f.env["WORKTREE_AGENT"] = "manual"
	f.env["WORKTREE_OWNER_ID"] = "pending-owner"
	f.call("finish", path)

	recordPath := filepath.Join(f.env["XDG_STATE_HOME"], "worktree-manager", "tasks", id+".json")
	record := lifecycleJSON(t, f.read(recordPath))
	record["state"] = "creating"
	record["gitdir"] = ""
	delete(record, "finished_at")

	recordJSON, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}

	f.write(recordPath, string(recordJSON))
	report := f.callFail("status", "--owner-id", "pending-owner")
	row := lifecycleRow(t, report, "tasks", "id", id)
	lifecycleCheck(t, report["complete"] == false && row["observation"] == "unknown", "pending create looked like confirmed absence: %v", report)
}

func TestOwnerStatusPrefersDurableIdentity(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)

	first := f.call("create", "--owner-id", "first-owner")
	second := f.call("create", "--owner-id", "second-owner")
	secondID := lifecycleString(t, second, "id")
	f.env["WORKTREE_AGENT"] = "manual"
	f.env["WORKTREE_OWNER_ID"] = "second-owner"
	f.call("finish", lifecycleString(t, second, "path"))

	firstPath := lifecycleString(t, first, "path")
	f.git("worktree", "unlock", firstPath)
	f.git("worktree", "lock", "--reason", "worktree-manager:"+secondID, firstPath)

	report := f.callFail("status", "--owner-id", "second-owner")
	row := lifecycleRow(t, report, "tasks", "id", secondID)
	lifecycleCheck(t, report["complete"] == false && row["observation"] == "identity_unverified", "mutable lock overrode another task's durable marker: %v", report)

	report = f.call("status", "--owner-id", "first-owner")
	row = lifecycleRow(t, report, "tasks", "id", first["id"])
	lifecycleCheck(t, row["observation"] == "available" && row["observed_path"] == firstPath, "the durable marker did not identify its own checkout: %v", report)
}

func TestOwnerStatusChecksRegistrationBacklink(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	f.git("config", "worktree.useRelativePaths", "true")

	aliasPath := filepath.Join(f.repo, ".worktrees", "a-alias")
	targetPath := filepath.Join(f.repo, ".worktrees", "z-target")
	alias := f.call("create", "--path", aliasPath, "--owner-id", "alias-owner")
	target := f.call("create", "--path", targetPath, "--owner-id", "target-owner")

	gitDir := lifecycleString(t, target, "gitdir")
	f.write(filepath.Join(aliasPath, ".git"), "gitdir: "+gitDir+"\n")

	report := f.call("status", "--owner-id", "target-owner")
	row := lifecycleRow(t, report, "tasks", "id", target["id"])
	lifecycleCheck(t, row["observation"] == "available" && row["observed_path"] == targetPath, "another checkout's pointer displaced the registered checkout: %v", report)

	report = f.callFail("status", "--owner-id", "alias-owner")
	row = lifecycleRow(t, report, "tasks", "id", alias["id"])
	lifecycleCheck(t, report["complete"] == false && row["observation"] == "identity_unverified", "conflicting Git pointer lost uncertainty: %v", report)
}

func TestCallerConflicts(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	f.env["CODEX_THREAD_ID"], f.env["CLAUDE_CODE_SESSION_ID"] = "codex-owner", "claude-owner"
	before := f.git("for-each-ref", "--format=%(refname)")
	rejected := lifecycleObject(t, lifecycleJSON(t, f.fail(f.binary, "create").stdout)["error"])
	lifecycleCheck(t, rejected["code"] == "invalid_arguments" && strings.Contains(fmt.Sprint(rejected["message"]), "multiple agent environments"), "ambiguous identity was not rejected: %v", rejected)
	lifecycleCheck(t, f.git("for-each-ref", "--format=%(refname)") == before, "ambiguous caller changed refs")

	for _, selector := range []string{"flag", "environment"} {
		args := []string{"create", "--agent", "claude"}

		if selector == "environment" {
			f.env["WORKTREE_AGENT"] = "claude"
			args = []string{"create"}
		}

		selected := f.call(args...)
		lifecycleCheck(t, selected["agent"] == "claude" && selected["owner_id"] == "claude-owner", "selected caller borrowed owner: %v", selected)

		f.env["WORKTREE_AGENT"] = "claude"
		f.call("finish", lifecycleString(t, selected, "path"))
	}

	f.env["WORKTREE_AGENT"] = "../escape"
	invalid := lifecycleObject(t, lifecycleJSON(t, f.fail(f.binary, "create").stdout)["error"])
	lifecycleCheck(t, invalid["code"] == "invalid_arguments", "invalid inferred slug was not rejected: %v", invalid)
}

func TestLifecycleProtectionAndReconciliation(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	created := f.call("create", "--agent", "codex", "--owner-id", "full-launch-token")
	path, id := lifecycleString(t, created, "path"), lifecycleString(t, created, "id")
	lifecycleCheck(t, created["state"] == "active" && f.exists(path), "creation did not confirm checkout: %v", created)
	lifecycleCheck(t, path == filepath.Join(f.repo, ".worktrees", "codex-"+id[:8]) && len(id) == 32, "allocation identity mismatch: %v", created)
	lifecycleCheck(t, created["agent"] == "codex" && created["owner_id"] == "full-launch-token" && created["branch"] == "worktree/"+filepath.Base(path), "allocation metadata mismatch: %v", created)

	human := f.run(f.binary, "status").stdout
	lifecycleCheck(t, strings.Contains(human, "full-launch-token") && strings.Contains(human, lifecycleString(t, created, "branch")), "human status lost ownership: %s", human)

	linkedResult := f.execute(path, f.binary, "create", "--agent", "claude", "--json")
	lifecycleCheck(t, linkedResult.code == 0, "linked create failed: %s%s", linkedResult.stdout, linkedResult.stderr)
	linked := lifecycleObject(t, lifecycleJSON(t, linkedResult.stdout)["result"])
	linkedPath, linkedID := lifecycleString(t, linked, "path"), lifecycleString(t, linked, "id")
	lifecycleCheck(t, filepath.Dir(linkedPath) == filepath.Join(f.repo, ".worktrees") && strings.HasPrefix(lifecycleString(t, linked, "branch"), "worktree/claude-"), "linked allocation used another root: %v", linked)
	f.call("finish", linkedPath)
	record := filepath.Join(f.env["XDG_STATE_HOME"], "worktree-manager", "tasks", linkedID+".json")
	legacy := lifecycleJSON(t, f.read(record))
	legacy["state"] = "finished"
	delete(legacy, "agent")

	legacyJSON, err := json.Marshal(legacy)
	if err != nil {
		t.Fatal(err)
	}

	f.write(record, string(legacyJSON))
	lifecycleCheck(t, lifecycleRow(t, f.call("status"), "tasks", "id", linkedID)["state"] == "finished", "legacy record became unreadable")
	f.gitAt(path, "branch", "-m", "task/first")
	observed := lifecycleRow(t, f.call("status"), "tasks", "id", id)
	lifecycleCheck(t, observed["observed_branch"] == "task/first" && observed["observed_path"] == path, "branch rename lost registration: %v", observed)
	f.gitAt(path, "checkout", "--detach")
	detached := lifecycleRow(t, f.call("status"), "tasks", "id", id)
	lifecycleCheck(t, detached["observation"] == "available" && detached["observed_branch"] == nil, "detached state not observed: %v", detached)

	displayFound := false

	for _, line := range strings.Split(f.run(f.binary, "status").stdout, "\n") {
		if strings.Contains(line, path) {
			displayFound = true

			lifecycleCheck(t, !strings.Contains(line, lifecycleString(t, created, "branch")), "detached display shows original branch: %s", line)
		}
	}

	lifecycleCheck(t, displayFound, "human status omitted detached task %s", id)
	f.gitAt(path, "checkout", "task/first")
	before := f.git("for-each-ref", "--format=%(refname)")
	rejected := f.fail(f.binary, "create", "--branch", "task/first", "--json")
	lifecycleCheck(t, rejected.code == 2 && strings.Contains(rejected.stderr, "already exists"), "existing branch not rejected: %+v", rejected)
	errorObject := lifecycleObject(t, lifecycleJSON(t, rejected.stdout)["error"])
	lifecycleCheck(t, reflect.DeepEqual(errorObject, map[string]any{"code": "invalid_arguments", "outcome": "rejected", "message": "allocation rejected: branch already exists; create requires a fresh named branch"}), "branch collision error changed: %v", errorObject)
	lifecycleCheck(t, strings.Contains(f.fail(f.binary, "create", "--path", filepath.Join(f.repo, ".git/not-a-checkout")).stderr, "administrative"), "administrative path was not rejected")
	lifecycleCheck(t, f.git("for-each-ref", "--format=%(refname)") == before, "rejection changed refs")
	nativePath := filepath.Join(f.root, "native-tools")
	f.mkdir(nativePath)

	for _, name := range []string{"awk", "basename", "cat", "column", "cut", "date", "dirname", "du", "find", "git", "head", "id", "lsof", "ls", "mkdir", "mktemp", "mv", "od", "printf", "pwd", "readlink", "rm", "sed", "sleep", "sort", "stat", "tail", "tr", "uname", "wc", "xargs"} {
		tool, lookupErr := exec.LookPath(name)
		if lookupErr == nil {
			if linkErr := os.Symlink(tool, filepath.Join(nativePath, name)); linkErr != nil {
				t.Fatal(linkErr)
			}
		}
	}

	previousPath := f.env["PATH"]
	f.env["PATH"] = nativePath
	nativeReport := f.call("prune", "--all")
	lifecycleCheck(t, lifecycleRow(t, nativeReport, "worktrees", "path", path)["reason"] == "active task", "runtime-free prune lost protection")

	f.env["PATH"] = previousPath
	lifecycleCheck(t, lifecycleObject(t, f.call("status")["totals"])["linked_count"] == "1", "unexpected linked checkout total")
	lifecycleCheck(t, lifecycleRow(t, f.call("prune", "--all", "--force", "-a", "0"), "worktrees", "path", path)["action"] == "force-remove", "bulk force retained task protection")
	f.git("worktree", "unlock", path)
	lifecycleCheck(t, lifecycleRow(t, f.call("prune", "--all", "--force", "-a", "0"), "worktrees", "path", path)["action"] == "force-remove", "bulk force retained unlocked task protection")
	f.git("worktree", "lock", "--reason", "external owner", path)
	f.env["CODEX_THREAD_ID"] = "full-launch-token"
	f.fail(f.binary, "finish", path)
	lifecycleCheck(t, strings.TrimSpace(f.read(filepath.Join(lifecycleString(t, created, "gitdir"), "locked"))) == "external owner", "finish changed another owner's lock")
	f.git("worktree", "unlock", path)
	f.write(filepath.Join(path, "unfinished"), "keep me")
	f.fail(f.binary, "finish", path)
	lifecycleCheck(t, lifecycleRow(t, f.call("status"), "tasks", "id", id)["state"] == "active", "lost dirty checkout protection")
	lifecycleRemove(f, filepath.Join(path, "unfinished"))
	f.call("finish", path)
	delete(f.env, "CODEX_THREAD_ID")
	lifecycleCheck(t, !f.exists(path), "checkout survived finish")
	f.git("show-ref", "--verify", "refs/heads/task/first")
	f.git("worktree", "add", "-b", "replacement-registration", path)
	historical := lifecycleRow(t, f.call("status"), "tasks", "id", id)
	lifecycleCheck(t, historical["observation"] != "available" && historical["observed_path"] == nil, "replacement checkout adopted old identity: %v", historical)
	f.git("worktree", "remove", path)
	f.call("limits", "--max-worktrees", "0")
	denied := f.fail(f.binary, "create", "--branch", "blocked", "--json")
	lifecycleCheck(t, lifecycleObject(t, lifecycleJSON(t, denied.stdout)["error"])["code"] == "budget_full" && strings.Contains(denied.stderr, "full"), "budget denial changed: %+v", denied)
	lifecycleCheck(t, f.execute(f.repo, f.gitBinary, "show-ref", "--verify", "refs/heads/blocked").code != 0, "budget denial created branch")
	f.call("limits", "--max-worktrees", "off")
	lifecycleCheck(t, f.call("prune", f.repo)["outcome"] == "preview", "prune did not preview by default")
	forced := filepath.Join(f.root, "force-receipt")
	f.git("worktree", "add", "-b", "force-receipt", forced)
	f.write(filepath.Join(forced, "dirty"), "explicitly discard this fixture")
	lifecycleCheck(t, lifecycleRow(t, f.call("prune", "--force", "-a", "0", "--apply", f.repo), "worktrees", "path", forced)["outcome"] == "removed" && !f.exists(forced), "explicit force removal not confirmed")
	f.call("limits", "--max-worktrees", "1")
	f.fail(f.binary, "limits", "--max-worktrees", "off", "--max-bytes", "invalid")
	lifecycleCheck(t, f.git("config", "--local", "--get", "worktree.limit") == "1", "invalid combined limits partially mutated policy")
	f.call("limits", "--max-worktrees", "off", "--max-bytes", "off")
	lifecycleCheck(t, f.call("limits", "--global", "--max-worktrees", "9007199254740993")["max_worktrees"] == "9007199254740993", "large limit lost precision")
	f.call("limits", "--global", "--max-worktrees", "off")
}

func TestForcePrunesManagedTasks(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)

	for _, owner := range []string{"disconnected-owner", "another-owner"} {
		created := f.call("create", "--agent", "codex", "--owner-id", owner)
		path := lifecycleString(t, created, "path")
		id := lifecycleString(t, created, "id")
		branch := lifecycleString(t, created, "branch")
		gitdir := lifecycleString(t, created, "gitdir")

		f.write(filepath.Join(path, "untracked"), "discard fixture")
		f.git("worktree", "unlock", path)
		f.git("worktree", "lock", "--reason", "external owner", path)
		f.write(filepath.Join(gitdir, "index.lock"), "")

		normal := lifecycleRow(t, f.call("prune", "--worktree", path), "worktrees", "path", path)
		lifecycleCheck(t, normal["action"] == "skip", "ordinary prune lost protection: %v", normal)

		for _, args := range [][]string{
			{"prune", "--force", "-a", "0", "--all"},
			{"prune", "--force", "-a", "0", "--worktree", path},
		} {
			row := lifecycleRow(t, f.call(args...), "worktrees", "path", path)
			lifecycleCheck(t, row["action"] == "force-remove", "force preview retained checkout: %v", row)
		}

		before := lifecycleRow(t, f.call("status"), "tasks", "id", id)
		lifecycleCheck(t, before["state"] == "active" && f.exists(path) && f.exists(filepath.Join(gitdir, "locked")), "preview changed task or lock: %v", before)

		// Unavailable lsof is an optional probe and must not block force.
		wrappers := filepath.Join(f.root, owner+"-wrappers")
		f.mkdir(wrappers)
		lifecycleExecutable(f, filepath.Join(wrappers, "lsof"), "#!/bin/sh\nexit 1\n")
		originalPath := f.env["PATH"]
		f.env["PATH"] = wrappers + string(os.PathListSeparator) + originalPath

		// Native removal failures remain failures, without unlocking the worktree.
		wrapper := "#!/bin/sh\nif [ \"$3 $4\" = 'worktree remove' ]; then exit 1; fi\nexec " + lifecycleQuote(f.gitBinary) + " \"$@\"\n"
		lifecycleExecutable(f, filepath.Join(wrappers, "git"), wrapper)
		rejected := f.fail(f.binary, "prune", "--force", "-a", "0", "--worktree", path, "--apply", "--json")
		report := lifecycleObject(t, lifecycleJSON(t, rejected.stdout)["result"])
		retained := lifecycleRow(t, report, "worktrees", "path", path)
		lifecycleCheck(t, retained["outcome"] == "retained" && f.exists(path) && strings.TrimSpace(f.read(filepath.Join(gitdir, "locked"))) == "external owner", "failed force changed checkout or lock: %v", retained)
		lifecycleRemove(f, filepath.Join(wrappers, "git"))

		args := []string{"prune", "--force", "-a", "0", "--apply", "--all"}
		if owner == "another-owner" {
			args = []string{"prune", "--force", "-a", "0", "--apply", "--worktree=" + path}
		}

		row := lifecycleRow(t, f.call(args...), "worktrees", "path", path)
		lifecycleCheck(t, row["outcome"] == "removed" && !f.exists(path), "force did not remove checkout: %v", row)
		f.env["PATH"] = originalPath

		after := lifecycleRow(t, f.call("status"), "tasks", "id", id)
		lifecycleCheck(t, after["state"] == "removed" && after["observation"] == "missing", "removed task status: %v", after)
		f.git("show-ref", "--verify", "refs/heads/"+branch)
	}
}

func TestLifecycleEligibilityAndNestedProtection(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	changing := filepath.Join(f.root, "eligibility-changes")
	f.git("worktree", "add", "-b", "eligibility-changes", changing)
	dirty := filepath.Join(changing, "dirty")
	f.write(dirty, "becomes clean after preview")
	wrappers := filepath.Join(f.root, "wrappers")
	f.mkdir(wrappers)
	counter := filepath.Join(f.root, "lsof-counter")
	probe := filepath.Join(wrappers, "lsof")
	lifecycleExecutable(f, probe, "#!/bin/sh\nn=0\n[ ! -f "+lifecycleQuote(counter)+" ] || n=$(cat "+lifecycleQuote(counter)+")\nn=$((n+1))\nprintf '%s\\n' \"$n\" > "+lifecycleQuote(counter)+"\nif [ \"$n\" -eq 2 ]; then rm -f "+lifecycleQuote(dirty)+"; fi\nexit 0\n")
	previousPath := f.env["PATH"]
	f.env["PATH"] = wrappers + string(os.PathListSeparator) + previousPath
	report := f.call("prune", f.repo, "--apply")
	row := lifecycleRow(t, report, "worktrees", "path", changing)
	lifecycleCheck(t, row["outcome"] == "not_attempted" && f.exists(changing) && !f.exists(dirty), "changed eligibility was not retained: %v", row)
	f.env["PATH"] = previousPath
	f.git("worktree", "remove", changing)

	for _, movedOtherRepo := range []bool{false, true} {
		name := "outer"
		if movedOtherRepo {
			name = "outer-moved"
		}

		outer := filepath.Join(f.root, name)
		f.call("create", "--branch", name, "--path", outer)
		source := f.repo

		initial := filepath.Join(outer, "nested")
		if movedOtherRepo {
			source = filepath.Join(f.root, "other-repository")
			f.project(source, "main")
			initial = filepath.Join(f.root, "before-nesting")
		}

		created := f.execute(source, f.binary, "create", "--branch", "task/"+name, "--path", initial, "--json")
		lifecycleCheck(t, created.code == 0, "nested task allocation failed: %+v", created)

		nested := filepath.Join(outer, "nested")
		if movedOtherRepo {
			f.gitAt(source, "worktree", "move", "--force", "--force", initial, nested)
		}

		valuable := filepath.Join(nested, "uncommitted")
		f.write(valuable, "retain this active task's work\n")
		lifecycleExecutable(f, probe, "#!/bin/sh\nexit 0\n")
		f.env["PATH"] = wrappers + string(os.PathListSeparator) + previousPath
		row = lifecycleRow(t, f.call("prune", "--worktree", outer, "--force", "-a", "0", "--apply"), "worktrees", "path", outer)
		lifecycleCheck(t, strings.Contains(fmt.Sprint(row["reason"]), "separately registered") && row["outcome"] == "not_attempted" && f.read(valuable) == "retain this active task's work\n", "ancestor prune lost nested task: %v", row)
		f.env["PATH"] = previousPath
		f.fail(f.binary, "finish", nested)
		lifecycleRemove(f, valuable)
		f.call("finish", nested)
		f.call("finish", outer)
	}
}

func TestLifecyclePartialOutcomes(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	beforeMove, afterMove := filepath.Join(f.root, "before-move"), filepath.Join(f.root, "after-move")
	hook := filepath.Join(f.repo, ".git/hooks/post-checkout")
	prefix := "#!/bin/sh\nunset GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE GIT_INDEX_FILE\n"
	lifecycleExecutable(f, hook, prefix+"git -C "+lifecycleQuote(f.repo)+" worktree move --force --force "+lifecycleQuote(beforeMove)+" "+lifecycleQuote(afterMove)+"\n")
	moved := f.call("create", "--branch", "moved-task", "--path", beforeMove)
	lifecycleCheck(t, moved["state"] == "active" && moved["path"] == afterMove, "hook-moved allocation not reconciled: %v", moved)

	secondMove := filepath.Join(f.root, "second-move")
	f.git("worktree", "move", "--force", "--force", afterMove, secondMove)
	lifecycleCheck(t, lifecycleRow(t, f.call("status"), "tasks", "id", moved["id"])["observed_path"] == secondMove, "later move lost registration")
	f.call("finish", secondMove)

	vanished := filepath.Join(f.root, "vanished")
	f.env["CODEX_THREAD_ID"] = "calling-agent-id"
	lifecycleExecutable(f, hook, prefix+"git -C "+lifecycleQuote(f.repo)+" worktree remove --force --force "+lifecycleQuote(vanished)+"\n")
	missing := f.callFail("create", "--branch", "vanished-task", "--path", vanished)
	lifecycleKeys(t, missing, "path", "branch", "state", "agent", "owner_id", "error")
	lifecycleCheck(t, missing["state"] == "uncertain" && !f.exists(vanished), "vanished task was not uncertain: %v", missing)
	f.env["CODEX_THREAD_ID"] = "different-owner"
	f.fail(f.binary, "finish", vanished)
	f.env["CODEX_THREAD_ID"] = "calling-agent-id"
	lifecycleCheck(t, f.call("finish", vanished)["state"] == "removed", "absent allocation did not recover")
	lifecycleExecutable(f, hook, "#!/bin/sh\nexit 7\n")
	partial := f.callFail("create", "--branch", "hook-failure")
	lifecycleKeys(t, partial, "path", "branch", "state", "agent", "owner_id", "error")
	lifecycleCheck(t, partial["state"] == "active" && f.exists(lifecycleString(t, partial, "path")) && strings.Contains(fmt.Sprint(partial["error"]), "exit status 7"), "hook failure lost surviving checkout evidence: %v", partial)
	lifecycleRemove(f, hook)
	f.call("finish", lifecycleString(t, partial, "path"))
	next := f.call("create", "--verbose")
	nextPath := lifecycleString(t, next, "path")
	recordPath := filepath.Join(f.env["XDG_STATE_HOME"], "worktree-manager", "tasks", lifecycleString(t, next, "id")+".json")
	next["state"] = "uncertain"

	data, marshalErr := json.Marshal(next)
	if marshalErr != nil {
		t.Fatal(marshalErr)
	}

	f.write(recordPath, string(data))
	lifecycleRemove(f, filepath.Join(lifecycleString(t, next, "gitdir"), "worktree-manager-task.json"))
	f.call("finish", nextPath)
	lifecycleCheck(t, !f.exists(nextPath), "uncertain registration did not recover")
}

func TestFinishFromSubdirectory(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	f.fail(f.binary, "finish")
	f.env["CODEX_THREAD_ID"] = "owner"
	path := lifecycleString(t, f.call("start", "topic"), "path")
	sub := filepath.Join(path, "sub")
	f.mkdir(sub)
	f.gitAt(path, "commit", "--allow-empty", "-m", "preserve me")
	head := f.gitAt(path, "rev-parse", "HEAD")
	f.env["CODEX_THREAD_ID"] = "another"
	f.fail(f.binary, "finish", path)
	f.env["CODEX_THREAD_ID"] = "owner"
	f.fail(f.binary, "finish", sub)
	f.write(filepath.Join(f.repo, ".git", "info", "exclude"), "custom-output/\n")
	f.mkdir(filepath.Join(sub, "custom-output"))
	f.write(filepath.Join(sub, "custom-output", "bundle.js"), "generated")
	f.write(filepath.Join(path, "dirty"), "keep")
	f.fail(f.binary, "finish", path)
	lifecycleCheck(t, strings.Contains(f.git("worktree", "list", "--porcelain"), "locked worktree-manager:"), "failed finish lost lock")
	lifecycleRemove(f, filepath.Join(path, "dirty"))
	finished := f.execute(sub, f.binary, "finish")
	lifecycleCheck(t, finished.code == 0 && !f.exists(path) && !strings.Contains(f.git("worktree", "list"), path) && f.git("rev-parse", "topic") == head, "finish failed: %+v", finished)
}

func TestFinishPrefersCurrentRegistration(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	original := f.call("create")
	path := lifecycleString(t, original, "path")
	moved := filepath.Join(f.root, "moved")
	f.git("worktree", "move", "--force", "--force", path, moved)
	replacement := f.call("create", "--path", path)
	f.call("finish", path)
	lifecycleCheck(t, !f.exists(path) && f.exists(moved), "finish confused reused checkout path")
	f.git("show-ref", "--verify", "refs/heads/"+lifecycleString(t, replacement, "branch"))
	f.call("finish", moved)
}

func TestAllocationPrunesAtCapacity(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	old := filepath.Join(f.root, "merged")
	f.git("worktree", "add", "-b", "merged", old)
	other := filepath.Join(f.root, "other")
	f.project(other, "main")
	unrelated := filepath.Join(f.root, "unrelated")
	f.gitAt(other, "worktree", "add", "-b", "unrelated", unrelated)
	policyRun(f, other, true, nil, "refresh")
	f.call("limits", "--max-worktrees", "2")
	first := f.call("start", "active")
	active := lifecycleString(t, first, "path")
	lifecycleCheck(t, f.exists(old), "pruned below capacity")

	f.fail(f.binary, "create", "--branch", "merged")
	lifecycleCheck(t, f.exists(old), "invalid branch triggered cleanup")

	second := f.call("create", "--branch", "second")
	lifecycleCheck(t, !f.exists(old) && f.exists(active) && f.exists(lifecycleString(t, second, "path")), "wrong local cleanup: %v", second)
	lifecycleCheck(t, f.exists(unrelated), "local limit triggered global cleanup")
	f.git("show-ref", "--verify", "refs/heads/merged")
	denied := f.fail(f.binary, "start", "blocked", "--json")
	lifecycleCheck(t, lifecycleObject(t, lifecycleJSON(t, denied.stdout)["error"])["code"] == "budget_full", "lost budget error: %+v", denied)
	lifecycleCheck(t, strings.Count(denied.stderr, "automatic prune") == 1, "expected one prune: %+v", denied)
	lifecycleCheck(t, f.exists(active) && f.execute(f.repo, f.gitBinary, "show-ref", "--verify", "refs/heads/blocked").code != 0, "blocked allocation mutated worktrees")
}

func TestStartPrunesGlobalBudget(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	other := filepath.Join(f.root, "other")
	f.project(other, "main")
	old := filepath.Join(f.root, "other-merged")
	f.gitAt(other, "worktree", "add", "-b", "merged", old)
	policyRun(f, other, true, nil, "refresh")
	f.call("limits", "--global", "--max-worktrees", "1")
	created := f.call("start", "next")
	lifecycleCheck(t, !f.exists(old) && f.exists(lifecycleString(t, created, "path")), "global capacity not reclaimed: %v", created)
}

func TestAllocationProtectsSourceAndHonorsZeroBudget(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	source := filepath.Join(f.root, "source")
	old := filepath.Join(f.root, "old")
	f.git("worktree", "add", "-b", "source", source)
	f.git("worktree", "add", "-b", "old", old)
	f.call("limits", "--max-worktrees", "0")
	f.fail(f.binary, "start", "impossible")
	lifecycleCheck(t, f.exists(old) && f.exists(source), "zero budget triggered cleanup")

	f.mkdir(filepath.Join(old, "node_modules"))
	f.write(filepath.Join(old, "node_modules", "output"), strings.Repeat("x", 65536))
	f.call("limits", "--max-worktrees", "off", "--max-bytes", "48KiB")
	created := f.call("create", "--repo", source, "--branch", "from-source")
	lifecycleCheck(t, f.exists(source) && !f.exists(old) && f.exists(lifecycleString(t, created, "path")), "byte budget cleanup removed the wrong checkout: %v", created)
}

func TestAllocationRetainsNestedRegistration(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)
	outer := filepath.Join(f.root, "outer")
	child := filepath.Join(outer, ".worktrees", "child")
	f.git("worktree", "add", "-b", "outer", outer)
	f.git("worktree", "add", "-b", "child", child)
	f.write(filepath.Join(child, "tracked"), "unfinished")
	f.call("limits", "--max-worktrees", "2")
	denied := f.execute(f.repo, f.binary, "start", "blocked", "--json")
	lifecycleCheck(t, f.exists(child) && f.read(filepath.Join(child, "tracked")) == "unfinished" && strings.Contains(f.git("worktree", "list", "--porcelain"), "worktree "+child+"\n"), "nested checkout lost: %+v", denied)
	lifecycleCheck(t, denied.code == 1 && lifecycleObject(t, lifecycleJSON(t, denied.stdout)["error"])["code"] == "budget_full", "unexpected allocation: %+v", denied)
}
