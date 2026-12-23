package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/charmbracelet/x/ansi"
	"github.com/lanej/charmed/theme"
	"github.com/spf13/cobra"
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

func (p *policy) configCommand(status *int) *cobra.Command {
	cmd := &cobra.Command{
		Use:     "config",
		Short:   "Show or change cleanup and recovery settings",
		GroupID: "settings",
		Long: `Inspect the active settings without writing. Set one or more flags to update that file together.

STAGEHAND_CONFIG takes precedence over WORKTREE_CONFIG, then the Stagehand and legacy worktree-manager config.json files under XDG_CONFIG_HOME (default ~/.config). The first edit creates stagehand/config.json when no file is selected.

Archive cleanup requires sqlite3 and an exact archived Codex owner. The same switch controls an installed macOS listener. Normal prune checks still apply.`,
		Example: `stagehand config
stagehand config --archive-cleanup on --grace-period 24h
stagehand config --archive-cleanup off
stagehand config --recovery-owners none
stagehand prune --all`,
		Args: func(cmd *cobra.Command, args []string) error {
			if err := cobra.NoArgs(cmd, args); err != nil {
				*status = 2
				return err
			}

			return nil
		},
	}
	f := cmd.Flags()
	machine := f.Bool("json", false, "Report effective settings as JSON")

	cmd.SetFlagErrorFunc(func(_ *cobra.Command, err error) error {
		*status = 2
		return fmt.Errorf("%w; run stagehand config --help", err)
	})

	var enabled, grace, owners string

	f.Func("archive-cleanup", "Allow cleanup of archived tasks (`on|off`, standalone default off)", func(value string) error {
		if value != "on" && value != "off" {
			return errors.New("use on or off")
		}

		enabled = value

		return nil
	})
	f.Func("grace-period", "Wait `DURATION` after archive or later activity (0, 24h, 7d)", func(value string) error {
		if value == "" {
			return errors.New("use 0 or a duration such as 24h or 7d")
		}

		grace = value
		_, err := archiveGrace(archiveSettings{GracePeriod: value})

		return err
	})
	f.Func("recovery-owners", "Replace the --wip-push allowlist with `OWNERS` separated by commas, or none", func(value string) error {
		owners = value

		return settings{RecoveryAllowedGitHubOwners: strings.Split(value, ",")}.validate()
	})

	cmd.RunE = func(_ *cobra.Command, _ []string) error {
		*status = 1

		if err := p.configure(enabled, grace, owners, *machine); err != nil {
			return err
		}

		*status = 0

		return nil
	}

	return cmd
}

func (p *policy) configure(enabled, grace, owners string, machine bool) error {
	file, err := selectSettings()
	if err != nil {
		return err
	}

	edit := enabled != "" || grace != "" || owners != ""
	if edit {
		err = file.update(enabled, grace, owners)
	} else {
		err = file.load(false)
	}

	if err != nil {
		return err
	}

	if machine {
		file.applyDefaults()
		return p.result("config", file, true)
	}

	return file.show(edit)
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

	out, width := terminalOutput()
	palette := theme.New(theme.Dark)

	color := cmp.Or(palette.ConfigOff, palette.Muted)
	if file.ArchiveCleanup.isEnabled() {
		color = cmp.Or(palette.ConfigOn, palette.Success)
	}

	label := palette.Text().Bold(true)
	command := palette.Text().Foreground(palette.Markup.Code)

	lines := []string{
		palette.Heading().Render(heading) + "  " + palette.Subtle().Render("("+source+")"),
		"  " + palette.Text().Foreground(palette.Info).Render(printable(file.Path)),
		"",
		"  " + label.Render("Archive cleanup") + "   " + palette.Text().Foreground(color).Bold(true).Render(state),
		"  " + label.Render("Grace period") + "      " + palette.Text().Render(printable(file.ArchiveCleanup.GracePeriod)),
		"  " + label.Render("Recovery owners") + "   " + palette.Text().Render(owners),
		"",
		palette.Subtle().Render("Archive cleanup needs sqlite3 and affects any installed macOS archive listener."),
		"",
		palette.Heading().Render("Next steps"),
	}
	for _, hint := range []struct{ example, detail string }{
		{"stagehand config --archive-cleanup on", "Enable archive cleanup"},
		{"stagehand config --archive-cleanup off", "Protect archived tasks"},
		{"stagehand config --grace-period 24h", "Wait a day after archive or activity"},
		{"stagehand config --help", "See all settings"},
		{"stagehand prune --all", "Preview eligible worktrees"},
	} {
		line := "  " + command.Render(hint.example)
		if width == 0 || width >= 80 {
			line += strings.Repeat(" ", 40-len(hint.example))
		} else {
			line += "\n    "
		}

		lines = append(lines, line+palette.Subtle().Render(hint.detail))
	}

	_, err := fmt.Fprintln(out, fitOutput(ansi.Wrap(strings.Join(lines, "\n"), width, ""), width))

	return err
}
