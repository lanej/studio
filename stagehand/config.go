package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

type settingsFile struct {
	Path   string `json:"path"`
	Source string `json:"source"`
	Exists bool   `json:"exists"`
	settings
}

// Keep inspection, edits, and prune on the same file. A legacy file remains
// authoritative until a Stagehand file is explicitly created.
func selectSettings() (settingsFile, error) {
	for _, key := range []string{"STAGEHAND_CONFIG", "WORKTREE_CONFIG"} {
		if path := os.Getenv(key); path != "" {
			return settingsFile{Path: path, Source: key}, nil
		}
	}

	root := os.Getenv("XDG_CONFIG_HOME")
	if root == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return settingsFile{}, err
		}

		root = filepath.Join(home, ".config")
	}

	current := settingsFile{Path: filepath.Join(root, "stagehand", "config.json"), Source: "stagehand"}
	if _, err := os.Lstat(current.Path); !errors.Is(err, os.ErrNotExist) {
		return current, err
	}

	legacy := filepath.Join(root, "worktree-manager", "config.json")
	//nolint:gosec // rationale: Inspect only the legacy file under the user-selected config root.
	if _, err := os.Lstat(legacy); !errors.Is(err, os.ErrNotExist) {
		return settingsFile{Path: legacy, Source: "legacy"}, err
	}

	return current, nil
}

func (file *settingsFile) load(edit bool) error {
	info, err := os.Lstat(file.Path)
	if errors.Is(err, os.ErrNotExist) && (edit || file.Source == "stagehand") {
		return nil
	}

	if err != nil {
		return err
	}

	stat, isUnix := info.Sys().(*syscall.Stat_t)
	if edit && (!info.Mode().IsRegular() || (isUnix && stat.Nlink != 1)) {
		return fmt.Errorf("refusing to replace linked or non-regular settings file %q", file.Path)
	}

	data, err := os.ReadFile(file.Path)
	if err != nil {
		return err
	}

	data = bytes.TrimSpace(data)
	if !json.Valid(data) || data[0] != '{' {
		return fmt.Errorf("expected one JSON object in %q", file.Path)
	}

	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()

	if err = decoder.Decode(&file.settings); err != nil {
		return fmt.Errorf("read %q: %w", file.Path, err)
	}

	file.Exists = true

	return file.validate()
}

func (config settings) validate() error {
	for _, owner := range config.RecoveryAllowedGitHubOwners {
		if !ownerPattern.MatchString(owner) {
			return fmt.Errorf("invalid approved GitHub owner: %q", owner)
		}
	}

	_, err := archiveGrace(config.ArchiveCleanup)

	return err
}

func readSettings() (settings, error) {
	file, err := selectSettings()
	if err != nil {
		return settings{}, err
	}

	if err := file.load(false); err != nil {
		return settings{}, err
	}

	return file.settings, nil
}

const configHelp = `Usage: stagehand config [--archive-cleanup on|off] [--grace-period DURATION]
                        [--recovery-owners OWNER,OWNER|none] [--json]

With no settings flags, show the effective configuration and file without writing.
Settings flags update that file together. STAGEHAND_CONFIG takes precedence over
WORKTREE_CONFIG, then the Stagehand and legacy worktree-manager config.json files
under XDG_CONFIG_HOME (default ~/.config). New files use stagehand/config.json.

  stagehand config --archive-cleanup on    Allow exact archived Codex owners
  stagehand config --grace-period 7d       Wait after archive or later activity
  stagehand config --grace-period 0        No additional wait (default)
  stagehand config --archive-cleanup off   Protect archived tasks (standalone default)
  stagehand config --recovery-owners none  Clear the GitHub recovery push allowlist

--recovery-owners replaces the whole allowlist for --wip-push. Archive cleanup
needs sqlite3 and also affects an installed macOS listener. Normal prune checks
still apply. Use stagehand status for owners and stagehand prune --all to preview.`

func (p *policy) configCommand(args []string) (int, error) {
	args, machine := jsonFlag(args)
	f := flags("config")
	f.Usage = func() {}

	var enabled, grace, owners string

	f.Func("archive-cleanup", "on or off", func(value string) error {
		if value != "on" && value != "off" {
			return errors.New("use on or off")
		}

		enabled = value

		return nil
	})
	f.Func("grace-period", "0 or a nonnegative duration", func(value string) error {
		if value == "" {
			return errors.New("use 0 or a duration such as 24h or 7d")
		}

		grace = value
		_, err := archiveGrace(archiveSettings{GracePeriod: value})

		return err
	})
	f.Func("recovery-owners", "comma-separated GitHub owners or none", func(value string) error {
		owners = value

		return settings{RecoveryAllowedGitHubOwners: strings.Split(value, ",")}.validate()
	})

	if err := f.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			_, writeErr := fmt.Fprintln(os.Stdout, configHelp)

			return 0, writeErr
		}

		return 2, fmt.Errorf("%w; run stagehand config --help", err)
	}

	if f.NArg() != 0 {
		return 2, errors.New("unexpected config arguments; run stagehand config --help")
	}

	file, err := selectSettings()
	if err != nil {
		return 1, err
	}

	if f.NFlag() == 0 {
		err = file.load(false)
	} else {
		err = file.update(enabled, grace, owners)
	}

	if err != nil {
		return 1, err
	}

	if machine {
		file.applyDefaults()

		return 0, p.result("config", file, true)
	}

	return 0, file.show(f.NFlag() != 0)
}

func (file *settingsFile) applyDefaults() {
	if file.ArchiveCleanup.Enabled == nil {
		file.ArchiveCleanup.Enabled = new(false)
	}

	if file.ArchiveCleanup.GracePeriod == "" {
		file.ArchiveCleanup.GracePeriod = "0"
	}

	if file.RecoveryAllowedGitHubOwners == nil {
		file.RecoveryAllowedGitHubOwners = []string{}
	}
}

func (file *settingsFile) update(enabled, grace, owners string) (resultErr error) {
	// atomicJSON cleans its path. Reject parent traversal before it can resolve
	// differently from a read through a symlink.
	if strings.Contains("/"+file.Path+"/", "/../") {
		return fmt.Errorf("use a settings path without '..' to edit %q", file.Path)
	}

	// Lock the directory across read and atomic replacement. Locking the file
	// itself would leave concurrent editors waiting on the previous inode.
	directory := filepath.Dir(file.Path)
	if err := os.MkdirAll(directory, 0o750); err != nil {
		return err
	}

	//nolint:gosec // rationale: Lock only the caller's chosen settings directory.
	dir, err := os.Open(directory)
	if err != nil {
		return err
	}
	defer func() { resultErr = errors.Join(resultErr, dir.Close()) }()

	if err := syscall.Flock(int(dir.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}

	if err := file.load(true); err != nil {
		return err
	}

	if enabled != "" {
		file.ArchiveCleanup.Enabled = new(enabled == "on")
	}

	if grace != "" {
		file.ArchiveCleanup.GracePeriod = grace
	}

	if owners != "" {
		file.RecoveryAllowedGitHubOwners = strings.Split(owners, ",")
		if owners == "none" {
			file.RecoveryAllowedGitHubOwners = []string{}
		}
	}

	if err := atomicJSON(file.Path, file.settings); err != nil {
		return err
	}

	file.Exists = true

	return nil
}

func (file *settingsFile) show(saved bool) error {
	source := file.Source
	if !file.Exists {
		source += ", defaults, no file yet"
	}

	state := "off"
	if file.ArchiveCleanup.isEnabled() {
		state = "on"
	} else if file.ArchiveCleanup.Enabled == nil {
		state = "off (default)"
	}

	file.applyDefaults()

	owners := strings.Join(file.RecoveryAllowedGitHubOwners, ", ")
	if owners == "" {
		owners = "none"
	}

	heading := "Settings"
	if saved {
		heading = "Saved settings"
	}

	_, err := fmt.Fprintf(os.Stdout, `%-18s%s (%s)
Archive cleanup   %s
Grace period      %s
Recovery owners   %s

Archive cleanup needs sqlite3 and affects any installed macOS archive listener.

  stagehand config --archive-cleanup on    Enable archive cleanup
  stagehand config --archive-cleanup off   Keep archived tasks protected
  stagehand config --grace-period 24h      Wait a day after archive or activity
  stagehand config --help                  See all settings
  stagehand prune --all                    Preview eligible worktrees
`, heading, printable(file.Path), source, state, printable(file.ArchiveCleanup.GracePeriod), owners)

	return err
}
