//go:build integration

package acceptance

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestConfigFileSelection(t *testing.T) {
	f := newFixture(t)
	delete(f.env, "WORKTREE_CONFIG")
	root := f.env["XDG_CONFIG_HOME"]
	current := filepath.Join(root, "stagehand", "config.json")
	legacy := filepath.Join(root, "worktree-manager", "config.json")

	display := f.run(f.binary, "config").stdout
	lifecycleCheck(t, strings.Contains(display, current) && strings.Contains(display, "off (default)") && strings.Contains(display, "--archive-cleanup on"), "missing effective file or setup instructions: %s", display)

	report := f.call("config")
	lifecycleCheck(t, report["path"] == current && report["exists"] == false && !f.exists(current), "inspection created or selected the wrong file: %v", report)
	lifecycleCheck(t, lifecycleObject(t, report["archive_cleanup"])["enabled"] == false, "standalone defaults unexpectedly allow archive cleanup: %v", report)

	f.write(legacy, `{"recovery_allowed_github_owners":["sandbox"],"archive_cleanup":{"grace_period":"7d"}}`)
	report = f.call("config", "--archive-cleanup", "on")
	lifecycleCheck(t, report["path"] == legacy && report["source"] == "legacy" && !f.exists(current), "shadowed legacy configuration: %v", report)
	saved := lifecycleJSON(t, f.read(legacy))
	archive := lifecycleObject(t, saved["archive_cleanup"])
	lifecycleCheck(t, archive["enabled"] == true && archive["grace_period"] == "7d" && lifecycleRows(t, saved["recovery_allowed_github_owners"])[0] == "sandbox", "lost legacy values: %v", saved)

	f.write(current, `{"archive_cleanup":{"enabled":false}}`)
	before := f.read(current)
	f.env["WORKTREE_CONFIG"] = legacy
	alternate := filepath.Join(root, "custom", "settings.json")
	f.env["STAGEHAND_CONFIG"] = alternate
	report = f.call("config", "--grace-period", "12h", "--recovery-owners", "one,two")
	lifecycleCheck(t, report["path"] == alternate && report["source"] == "STAGEHAND_CONFIG" && f.exists(alternate) && f.read(current) == before, "override did not take precedence: %v", report)

	saved = lifecycleJSON(t, f.read(alternate))
	_, explicit := lifecycleObject(t, saved["archive_cleanup"])["enabled"]
	lifecycleCheck(t, !explicit, "unrelated edit persisted an opt-out: %v", saved)

	report = f.call("config", "--recovery-owners", "none")
	lifecycleCheck(t, len(lifecycleRows(t, report["recovery_allowed_github_owners"])) == 0 && lifecycleObject(t, report["archive_cleanup"])["grace_period"] == "12h", "clearing push permissions altered archive settings: %v", report)
	delete(f.env, "STAGEHAND_CONFIG")
	delete(f.env, "WORKTREE_CONFIG")
	f.call("config", "--grace-period", "0")
	saved = lifecycleJSON(t, f.read(current))
	lifecycleCheck(t, lifecycleObject(t, saved["archive_cleanup"])["enabled"] == false, "lost explicit opt-out when editing grace period: %v", saved)
	lifecycleCheck(t, !strings.Contains(f.run(f.binary, "config").stdout, "off (default)"), "explicit opt-out was displayed as a default")
	lifecycleCheck(t, f.call("config")["path"] == current, "preferred legacy over Stagehand settings")
}

func TestConfigRejectsUnsafeEdits(t *testing.T) {
	f := newFixture(t)
	path := f.env["WORKTREE_CONFIG"]
	before := f.read(path)

	for _, args := range [][]string{{"--archive-cleanup", "maybe"}, {"--archive-cleanup", "on", "--grace-period", "-1h"}, {"--recovery-owners", "repo/owner"}} {
		failed := f.fail(append([]string{f.binary, "config", "--json"}, args...)...)
		lifecycleCheck(t, failed.code == 2 && lifecycleJSON(t, failed.stdout)["error"] != nil && f.read(path) == before, "invalid changes affected the file: %v", failed)
	}

	link := filepath.Join(f.root, "linked-config")
	policySymlink(t, path, link)
	f.env["STAGEHAND_CONFIG"] = link
	f.fail(f.binary, "config", "--archive-cleanup", "on")
	lifecycleCheck(t, f.read(path) == before && f.read(link) == before, "replaced linked settings")

	target := filepath.Join(f.root, "other", "dir")
	f.mkdir(target)
	policySymlink(t, target, filepath.Join(f.root, "alias"))
	f.write(filepath.Join(f.root, "other", "worktree-config.json"), "{}")
	f.env["STAGEHAND_CONFIG"] = f.root + "/alias/../worktree-config.json"
	f.fail(f.binary, "config", "--archive-cleanup", "on")
	lifecycleCheck(t, f.read(path) == before, "parent traversal redirected a write")
	delete(f.env, "STAGEHAND_CONFIG")

	for _, invalid := range []string{`{"unsupported":true}`, `{} {}`, `{"archive_cleanup":`} {
		f.write(path, invalid)
		f.fail(f.binary, "config", "--archive-cleanup", "on")
		lifecycleCheck(t, f.read(path) == invalid, "overwrote invalid settings %s", invalid)
	}

	help := f.run(f.binary, "config", "--help")
	lifecycleCheck(t, strings.Contains(help.stdout, "--grace-period") && strings.Contains(help.stdout, "STAGEHAND_CONFIG"), "help depends on a valid file: %v", help)
}
