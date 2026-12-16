package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"text/template"
)

func policyDispatcher(executable, event string) []byte {
	return []byte("#!/bin/sh\n" + marker + "\nexec " + shellQuote(executable) + " policy hook " + event + " \"$@\"\n")
}

func refreshManagedFile(path string, update func([]byte) []byte) (resultErr error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		return err
	}

	if !info.Mode().IsRegular() {
		return nil
	}

	contents, err := readInventoryMetadata(path)
	if err != nil {
		return err
	}

	next := update([]byte(contents))
	if next == nil {
		return nil
	}

	if ownershipErr := verifyInventoryOwnership(path); ownershipErr != nil {
		return ownershipErr
	}

	stage, err := os.CreateTemp(filepath.Dir(path), ".stagehand-upgrade-")
	if err != nil {
		return err
	}

	defer func() {
		if removeErr := os.Remove(stage.Name()); !errors.Is(removeErr, os.ErrNotExist) {
			resultErr = errors.Join(resultErr, removeErr)
		}
	}()

	if _, err = stage.Write(next); err == nil {
		err = stage.Chmod(info.Mode().Perm())
	}

	if err = errors.Join(err, stage.Close()); err != nil {
		return err
	}

	current, err := os.Lstat(path)
	if err != nil {
		return err
	}

	now, err := readInventoryMetadata(path)
	if err != nil {
		return err
	}

	if !os.SameFile(current, info) || now != contents {
		return fmt.Errorf("managed Stagehand file changed during upgrade: %s", path)
	}

	return os.Rename(stage.Name(), path)
}

func upgradePolicyDispatcher(path, event, previous, executable string) error {
	return refreshManagedFile(path, func(contents []byte) []byte {
		legacyStandalone := filepath.Join(filepath.Dir(filepath.Dir(executable)), "libexec", "git-worktree-policy")
		standalone := strings.Replace(string(policyDispatcher(legacyStandalone, event)), " policy hook ", " hook ", 1)

		if bytes.Equal(contents, policyDispatcher(previous, event)) || bytes.Equal(contents, []byte(standalone)) {
			return policyDispatcher(executable, event)
		}

		return nil
	})
}

func (p *policy) migrateWorktreeInstall(args []string) (int, error) {
	if len(args) != 0 {
		return 2, errors.New("unexpected installation migration arguments")
	}

	executable, err := os.Executable()
	if err != nil {
		return 1, err
	}

	previous := filepath.Join(filepath.Dir(executable), "worktree")
	if upgradeErr := upgradeRegisteredPolicyHooks(previous, executable); upgradeErr != nil {
		return 1, upgradeErr
	}

	home, err := os.UserHomeDir()
	if err != nil {
		return 1, err
	}

	if hookErr := p.upgradeDotfilesHooks(home, executable); hookErr != nil {
		return 1, hookErr
	}

	config := os.Getenv("XDG_CONFIG_HOME")
	if config == "" {
		config = filepath.Join(home, ".config")
	}

	fragments := []string{
		filepath.Join(config, "worktree-manager", "hooks.gitconfig"),
		filepath.Join(config, "stagehand", "hooks.gitconfig"),
	}
	if config != filepath.Join(home, ".config") {
		fragments = append(fragments, filepath.Join(home, ".config", "stagehand", "hooks.gitconfig"))
	}

	for _, fragment := range fragments {
		if err := p.upgradeConfiguredHooks(fragment, previous, executable); err != nil {
			return 1, err
		}
	}

	plist := filepath.Join(home, "Library", "LaunchAgents", codexHookLabel+".plist")

	return 0, refreshManagedFile(plist, func(contents []byte) []byte {
		label := []byte("<key>Label</key><string>" + codexHookLabel + "</string>")
		before := []byte(codexHookExecutableXML(previous))

		if !bytes.Contains(contents, label) || bytes.Count(contents, before) != 1 {
			return nil
		}

		return bytes.Replace(contents, before, []byte(codexHookExecutableXML(executable)), 1)
	})
}

func codexHookExecutableXML(executable string) string {
	return "<array><string>" + template.HTMLEscapeString(executable) +
		"</string><string>internal-codex-archive-hook</string></array>"
}

func upgradeRegisteredPolicyHooks(previous, executable string) error {
	root, err := registryDir()
	if err != nil {
		return err
	}

	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		return err
	}

	for _, entry := range entries {
		if entry.Type().IsRegular() && strings.HasSuffix(entry.Name(), ".json") {
			raw, err := readInventoryMetadata(filepath.Join(root, entry.Name()))
			if err != nil {
				return err
			}

			var record struct {
				Common gitText `json:"common_gitdir"`
			}

			if json.Unmarshal([]byte(raw), &record) != nil || !filepath.IsAbs(string(record.Common)) {
				continue
			}

			common := string(record.Common)

			resolved, err := canonical(common)
			if err != nil || resolved != common {
				continue
			}

			directory := filepath.Join(common, "hooks")

			info, err := os.Lstat(directory)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}

			if err != nil {
				return err
			}

			if !info.IsDir() {
				continue
			}

			for _, event := range hooks {
				if err := upgradePolicyDispatcher(filepath.Join(directory, event), event, previous, executable); err != nil {
					return err
				}
			}
		}
	}

	return nil
}

func (p *policy) upgradeConfiguredHooks(path, previous, executable string) error {
	//nolint:gosec // rationale: Inspect the generated configuration path within the user settings directory.
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		return err
	}

	if !info.Mode().IsRegular() {
		return nil
	}

	for _, hook := range stagehandHookEvents {
		key := "hook.worktree-manager-" + hook.name + ".command"

		current, err := p.git("", true, "config", "--file", path, "--get", key)
		if err != nil {
			return err
		}

		if current == shellQuote(previous)+" policy observe "+hook.event {
			if err := verifyInventoryOwnership(path); err != nil {
				return err
			}

			if _, err := p.command("", "config", "--file", path, "--replace-all", key,
				shellQuote(executable)+" policy observe "+hook.event, "^"+regexp.QuoteMeta(current)+"$"); err != nil {
				return err
			}
		}
	}

	return nil
}

func (p *policy) upgradeDotfilesHooks(home, executable string) error {
	provider, err := p.git("", true, "config", "--global", "--includes", "--get", "worktree.policyProvider")
	if err != nil || provider != "worktree-manager" {
		return err
	}

	path := filepath.Join(home, ".config", "dotfiles", "worktree-policy.gitconfig")

	info, err := os.Lstat(path)
	if err != nil {
		return err
	}

	if !info.Mode().IsRegular() {
		return fmt.Errorf("cannot migrate the configured Work Tree hooks through %s; configure dotfiles before retrying the install", path)
	}

	if ownerErr := verifyInventoryOwnership(path); ownerErr != nil {
		return ownerErr
	}

	for _, hook := range stagehandHookEvents {
		key := "hook.worktree-policy-" + hook.name + ".command"

		current, err := p.git("", true, "config", "--global", "--includes", "--get", key)
		if err != nil {
			return err
		}

		legacy := "~/.local/bin/git-worktree-policy-hook " + hook.event
		if current != legacy {
			continue
		}

		if _, err := p.command("", "config", "--file", path, key, shellQuote(executable)+" policy observe "+hook.event); err != nil {
			return err
		}
	}

	return nil
}
