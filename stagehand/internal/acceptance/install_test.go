//go:build integration

package acceptance

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"text/template"
)

func installCopy(t *testing.T, source, destination string) []byte {
	t.Helper()

	//nolint:gosec // rationale: The acceptance runner supplies its built binary or a test-owned fixture.
	data, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}

	//nolint:gosec // rationale: The copied executable is test-owned and must run from its temporary installation path.
	if err = os.WriteFile(destination, data, 0o755); err != nil {
		t.Fatal(err)
	}

	return data
}

func installChecksum(f *fixture, path string) {
	f.t.Helper()

	//nolint:gosec // rationale: Checksums are calculated from test-owned package fixtures.
	data, err := os.ReadFile(path)
	if err != nil {
		f.t.Fatal(err)
	}

	f.write(path+".sha256", fmt.Sprintf("%x  %s\n", sha256.Sum256(data), filepath.Base(path)))
}

func TestNativeInstallation(t *testing.T) {
	f := newFixture(t)
	version := strings.TrimSpace(f.read(filepath.Join(projectRoot(t), "VERSION")))
	name := "stagehand-" + runtime.GOOS + "-" + runtime.GOARCH
	fixtures := filepath.Join(f.root, "fixtures")
	f.mkdir(fixtures)

	for _, name := range []string{"uname", "awk", "sha256sum", "shasum", "cp", "sed", "mkdir", "mktemp", "rm", "basename", "chmod", "mv", "readlink", "grep"} {
		tool, err := exec.LookPath(name)
		if err == nil {
			if err = os.Symlink(tool, filepath.Join(fixtures, name)); err != nil {
				t.Fatal(err)
			}
		}
	}

	if linkErr := os.Symlink(f.gitBinary, filepath.Join(fixtures, "git")); linkErr != nil {
		t.Fatal(linkErr)
	}

	curl := filepath.Join(fixtures, "curl")
	lifecycleExecutable(f, curl, "#!/bin/sh\ncase \"$2\" in\n  https://github.com/lanej/studio/releases/download/studio-v1.0.0/*) ;;\n  *) exit 9 ;;\nesac\ncp \"$POLICY_FIXTURES/$(basename \"$2\")\" \"$4\"\n")
	packages := filepath.Join(f.root, "packages")
	f.mkdir(packages)
	packagePath := filepath.Join(packages, name)
	installCopy(t, f.binary, packagePath)
	installChecksum(f, packagePath)
	f.env["PATH"], f.env["POLICY_FIXTURES"] = fixtures, packages
	f.env["XDG_STATE_HOME"], f.env["XDG_CONFIG_HOME"] = filepath.Join(f.home, ".state"), filepath.Join(f.home, ".config")
	delete(f.env, "STAGEHAND_INSTALL_BINARY")

	installer := filepath.Join(projectRoot(t), "scripts/install-stagehand")
	install := func(source string, success bool) result {
		t.Helper()
		delete(f.env, "STAGEHAND_INSTALL_BINARY")

		delete(f.env, "STUDIO_RELEASE_TAG")

		if source != "" {
			f.env["STAGEHAND_INSTALL_BINARY"] = source
		} else {
			f.env["STUDIO_RELEASE_TAG"] = "studio-v1.0.0"
		}

		out := f.execute(f.repo, "/bin/sh", installer, version)
		lifecycleCheck(t, (out.code == 0) == success, "installer success=%t got %+v", success, out)

		return out
	}
	install("", true)

	destination := filepath.Join(f.home, ".local/bin/stagehand")
	legacy := filepath.Join(f.home, ".local/bin/worktree")
	legacyReceipt := filepath.Join(f.home, ".local/share/worktree-manager/install-receipt")

	//nolint:gosec // rationale: Read only the executable installed in this test's temporary home.
	original, err := os.ReadFile(destination)
	if err != nil {
		t.Fatal(err)
	}

	lifecycleCheck(t, strings.TrimSpace(f.run(destination, "--version").stdout) == "stagehand "+version, "installed executable version mismatch")
	lifecycleCheck(t, !f.exists(legacy), "fresh install created a worktree executable")

	lifecycleRemove(f, destination)
	lifecycleExecutable(f, legacy, "#!/bin/sh\necho worktree 0.2.1\n")
	f.write(legacyReceipt, fmt.Sprintf("0.2.1\n%x\n", sha256.Sum256([]byte(f.read(legacy)))))

	if linkErr := os.Symlink("worktree", destination); linkErr != nil {
		t.Fatal(linkErr)
	}

	lifecycleInit(f)
	gitdir := filepath.Join(f.repo, ".git")
	hooks := filepath.Join(gitdir, "hooks")
	registry := filepath.Join(f.env["XDG_STATE_HOME"], "git-worktree-policy/repositories")
	f.write(filepath.Join(registry, "upgrade.json"), fmt.Sprintf(`{"common_gitdir":%q}`, gitdir))

	standalone := filepath.Join(f.home, ".local/libexec/git-worktree-policy")
	f.mkdir(filepath.Dir(standalone))
	lifecycleExecutable(f, standalone, "#!/bin/sh\necho git-worktree-policy 0.1.1\n")
	policyReceipt := filepath.Join(f.home, ".local/share/git-worktree-policy/install-receipt")
	f.write(policyReceipt, fmt.Sprintf("0.1.1\n%x\n", sha256.Sum256([]byte(f.read(standalone)))))

	generated := "#!/bin/sh\n# git-worktree-policy dispatcher v1\nexec "
	f.write(filepath.Join(hooks, "pre-worktree"), generated+lifecycleQuote(legacy)+" policy hook pre-worktree \"$@\"\n")
	f.write(filepath.Join(hooks, "post-worktree"), generated+lifecycleQuote(standalone)+" hook post-worktree \"$@\"\n")

	custom := "#!/bin/sh\necho custom\n"
	f.write(filepath.Join(hooks, "post-checkout"), custom)
	f.write(filepath.Join(hooks, "pre-worktree.worktree-policy-original"), custom)

	fragment := filepath.Join(f.home, ".config/stagehand/hooks.gitconfig")
	f.mkdir(filepath.Dir(fragment))
	f.git("config", "--file", fragment, "hook.worktree-manager-checkout.command", lifecycleQuote(legacy)+" policy observe post-checkout")

	plist := filepath.Join(f.home, "Library/LaunchAgents/com.lanej.stagehand.codex-archive.plist")
	f.write(plist, "<key>Label</key><string>com.lanej.stagehand.codex-archive</string>\n<array><string>"+
		template.HTMLEscapeString(legacy)+"</string><string>internal-codex-archive-hook</string></array>\n")

	dotfilesConfig := filepath.Join(f.home, ".config/dotfiles/worktree-policy.gitconfig")
	f.write(dotfilesConfig, "[worktree]\n policyProvider = worktree-manager\n")
	globalConfig := filepath.Join(f.home, ".gitconfig")
	f.env["GIT_CONFIG_GLOBAL"] = globalConfig
	f.write(globalConfig, "[hook \"worktree-policy-pre\"]\n command = ~/.local/bin/git-worktree-policy-hook pre-worktree\n[include]\n path = "+dotfilesConfig+"\n")

	legacyLauncher := filepath.Join(f.home, ".local/bin/git-worktree-policy")
	lifecycleExecutable(f, legacyLauncher, "#!/bin/sh\nexec "+lifecycleQuote(standalone)+" \"$@\"\n")
	install(packagePath, true)
	lifecycleCheck(t, f.run(legacyLauncher, "--version").stdout == "git-worktree-policy 0.1.1\n",
		"existing global hook launcher lost its policy executable")
	lifecycleCheck(t, f.git("config", "--global", "--includes", "--get", "hook.worktree-policy-pre.command") ==
		lifecycleQuote(destination)+" policy observe pre-worktree", "old global hooks still invoke Work Tree")
	lifecycleRemove(f, legacyLauncher)
	install(packagePath, true)
	lifecycleCheck(t, !f.exists(standalone) && !f.exists(policyReceipt), "managed standalone policy installation was retained")
	lifecycleCheck(t, strings.Contains(f.read(filepath.Join(hooks, "pre-worktree")), lifecycleQuote(destination)), "installed worktree hook was stranded")
	lifecycleCheck(t, strings.Contains(f.read(filepath.Join(hooks, "post-worktree")), lifecycleQuote(destination)), "standalone policy hook was stranded")
	lifecycleCheck(t, f.read(filepath.Join(hooks, "post-checkout")) == custom && f.read(filepath.Join(hooks, "pre-worktree.worktree-policy-original")) == custom, "installer changed user hooks")
	lifecycleCheck(t, strings.Contains(f.read(plist), template.HTMLEscapeString(destination)), "existing LaunchAgent still names the retired executable")
	lifecycleCheck(t, f.git("config", "--file", fragment, "--get", "hook.worktree-manager-checkout.command") == lifecycleQuote(destination)+" policy observe post-checkout",
		"documented hook fragment still names the retired executable")
	lifecycleCheck(t, !f.exists(legacy) && !f.exists(legacyReceipt), "managed Work Tree installation was retained")
	lifecycleCheck(t, strings.TrimSpace(f.run(destination, "--version").stdout) == "stagehand "+version, "upgraded executable version mismatch")

	f.write(legacy, "unmanaged worktree\n")
	install(packagePath, true)
	lifecycleCheck(t, f.read(legacy) == "unmanaged worktree\n", "installer replaced an unmanaged command")

	bad := filepath.Join(f.root, "bad-policy")
	installCopy(t, f.binary, bad)
	f.write(bad+".sha256", strings.Repeat("0", 64)+"  "+filepath.Base(bad)+"\n")
	lifecycleCheck(t, strings.Contains(install(bad, false).stderr, "checksum mismatch"), "invalid checksum not rejected")
	lifecycleCheck(t, bytes.Equal([]byte(f.read(destination)), original), "checksum rejection changed installation")
	lifecycleExecutable(f, bad, "#!/bin/sh\necho wrong-version\n")
	installChecksum(f, bad)
	lifecycleCheck(t, strings.Contains(install(bad, false).stderr, "version or platform mismatch"), "wrong version not rejected")
	lifecycleCheck(t, bytes.Equal([]byte(f.read(destination)), original), "version rejection changed installation")
	lifecycleRemove(f, destination)
	f.write(destination, "user replacement\n")
	lifecycleCheck(t, strings.Contains(install(packagePath, false).stderr, "modified") && f.read(destination) == "user replacement\n", "modified installation overwritten")

	//nolint:gosec // rationale: Restore this test's installed executable to exercise concurrent replacement protection.
	if err = os.WriteFile(destination, original, 0o755); err != nil {
		t.Fatal(err)
	}

	//nolint:gosec // rationale: The restored test-owned executable must run during installer verification.
	if err = os.Chmod(destination, 0o755); err != nil {
		t.Fatal(err)
	}

	lifecycleExecutable(f, curl, "#!/bin/sh\nprintf 'concurrent replacement\\n' > \"$HOME/.local/bin/stagehand\"\ncp \"$POLICY_FIXTURES/$(basename \"$2\")\" \"$4\"\n")
	receipt := filepath.Join(f.home, ".local/share/stagehand/install-receipt")
	f.write(receipt, fmt.Sprintf("0.0.0\n%x\n", sha256.Sum256(original)))
	lifecycleCheck(t, strings.Contains(install("", false).stderr, "changed installation") && f.read(destination) == "concurrent replacement\n", "concurrent replacement was overwritten")
	lifecycleRemove(f, destination)
	f.write(destination, "user-managed binary\n")
	lifecycleRemove(f, receipt)
	lifecycleCheck(t, strings.Contains(install(packagePath, false).stderr, "unmanaged") && f.read(destination) == "user-managed binary\n", "unmanaged installation was overwritten")
	lifecycleRemove(f, destination)

	if err = os.Symlink(f.binary, destination); err != nil {
		t.Fatal(err)
	}

	lifecycleCheck(t, strings.Contains(install(packagePath, false).stderr, "unmanaged"), "unmanaged symlink was accepted")

	info, err := os.Lstat(destination)
	if err != nil {
		t.Fatal(err)
	}

	lifecycleCheck(t, info.Mode()&os.ModeSymlink != 0, "unmanaged symlink was replaced")
}
