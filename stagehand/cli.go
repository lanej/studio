package main

import (
	"fmt"
	"os"
	"strings"

	"github.com/charmbracelet/colorprofile"
	"github.com/charmbracelet/x/ansi"
	"github.com/lanej/charmed/cli"
	"github.com/lanej/charmed/theme"
	"github.com/spf13/cobra"
	"golang.org/x/term"
)

// Keep the existing parsers for commands with specialized argument contracts,
// including prune's combined short options and paths following --.
func (p *policy) publicCLI(args []string) (int, error) {
	root := &cobra.Command{
		Use:           "stagehand",
		Version:       version,
		Short:         "Manage Git worktrees and protect active tasks.",
		Example:       "stagehand start feature/example\nstagehand config\nstagehand prune --all",
		SilenceUsage:  true,
		SilenceErrors: true,
	}
	root.CompletionOptions.DisableDefaultCmd = true
	root.SetHelpCommandGroupID("settings")
	root.AddGroup(
		&cobra.Group{ID: "tasks", Title: "Worktrees"},
		&cobra.Group{ID: "settings", Title: "Configuration and help"},
	)

	status := 0

	root.SetHelpFunc(func(cmd *cobra.Command, _ []string) {
		if cmd.Name() == "prune" {
			var err error

			status, err = p.prune([]string{"--help"})
			if err != nil {
				cmd.PrintErrln(err)

				status = 1
			}

			return
		}

		cmd.InitDefaultHelpFlag()

		if err := commandHelp(cmd); err != nil {
			cmd.PrintErrln(err)

			status = 1
		}
	})

	for _, item := range []struct {
		use, short, group, detail string
		run                       func([]string) (int, error)
	}{
		{
			"start [BRANCH]", "Start a managed checkout", "tasks",
			"Create a new branch from local HEAD. At capacity, prune eligible worktrees and retry once. Add --verbose for the full task record or --json for machine output.",
			func(args []string) (int, error) { return p.create("start", args) },
		},
		{
			"create", "Choose a branch, owner and checkout path", "tasks",
			"Create a checkout with --branch NAME, --base HEAD, --path PATH or --repo PATH. At capacity, prune eligible worktrees and retry once. Set --agent SLUG and --owner-id ID to override detection. Use --json or --verbose for the full record.",
			func(args []string) (int, error) { return p.create("create", args) },
		},
		{
			"status", "Inspect repositories, tasks and their owners", "tasks",
			"Inspect registered worktrees and Codex owner status. Use --owner-id ID to select an owner and --json for machine output.",
			p.statusCommand,
		},
		{
			"finish [PATH]", "Remove a clean managed checkout", "tasks",
			"Finish the current checkout or supply its path. Use --json or --verbose for details.",
			p.finish,
		},
		{
			"prune [ROOT]", "Preview cleanup across a project or with --all", "tasks",
			"",
			p.prune,
		},
		{
			"limits", "Inspect or set worktree and disk budgets", "settings",
			"Set --max-worktrees N or --max-bytes SIZE. Use off to remove a limit. Select --repo PATH or --global. Add --json for machine output.",
			p.limits,
		},
		{
			"hooks", "Print or write Git hook configuration", "settings",
			"Print the Git hook configuration or use --file PATH to write a separate fragment.",
			p.hooksConfig,
		},
		{
			"install-codex-hook", "Install the macOS archive listener", "settings",
			"Install the macOS listener for Codex archive events. Use --print to preview the LaunchAgent.",
			p.installCodexHook,
		},
		{
			"policy", "Manage Git inventory and admission checks", "settings",
			"Use install, refresh, preflight, status --all, forget, configure, hook or observe.",
			p.run,
		},
	} {
		cmd := &cobra.Command{
			Use: item.use, Short: item.short, Long: item.detail, GroupID: item.group,
			DisableFlagParsing: true, DisableFlagsInUseLine: true,
			RunE: func(cmd *cobra.Command, rest []string) error {
				if len(rest) == 1 && (rest[0] == "--help" || rest[0] == "-h") {
					return cmd.Help()
				}

				var err error

				status, err = item.run(rest)

				return err
			},
		}
		root.AddCommand(cmd)
	}

	root.AddCommand(p.configCommand(&status))
	root.SetArgs(args)

	cmd, err := root.ExecuteContextC(p.ctx)
	if err != nil && cmd == root && len(args) > 0 {
		return 2, fmt.Errorf("unknown command: %s", printable(args[0]))
	}

	return status, err
}

// Match the output stream, never stdin. Help can run inside Git hooks, where
// querying the terminal background would consume input owned by the caller.
func terminalOutput() (*colorprofile.Writer, int) {
	out := colorprofile.NewWriter(os.Stdout, os.Environ())
	fd := int(os.Stdout.Fd())
	width := 80

	terminal := os.Getenv("TERM")
	if terminal == "" || terminal == "dumb" || !term.IsTerminal(fd) {
		out.Profile = colorprofile.NoTTY
		return out, 0
	}

	if cols, _, err := term.GetSize(fd); err == nil && cols > 0 {
		width = cols
	}

	if _, plain := os.LookupEnv("NO_COLOR"); plain {
		out.Profile = colorprofile.NoTTY
	}

	return out, width
}

func commandHelp(cmd *cobra.Command) error {
	out, width := terminalOutput()
	palette := theme.New(theme.Dark)
	formatter := cli.HelpFormatter{Theme: palette, Width: width}

	if cmd.Example != "" {
		examples := strings.Split(cmd.Example, "\n")
		for i, example := range examples {
			examples[i] = palette.Text().Foreground(palette.Markup.Code).Render(example)
		}

		cmd.Example = strings.Join(examples, "\n")
	}

	page := formatter.Format(cmd)
	if !cmd.HasParent() {
		title := palette.Heading().Render("Stagehand")
		if width > 0 {
			title = palette.Text().Foreground(palette.Markup.Code).Render("\U000F0E9E") + " " + title
		}

		page = title + "\n" + page
	}

	_, err := fmt.Fprintln(out, fitOutput(page, width))

	return err
}

// Trim padding from styled rows before hard wrapping long paths and flags.
// A redirected destination has no cell limit.
func fitOutput(text string, width int) string {
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		lines[i] = ansi.Hardwrap(strings.TrimRight(line, " "), width, true)
	}

	return strings.Join(lines, "\n")
}

// Keep the detailed prune contract in the embedded engine. Highlight the
// existing option and example lines without maintaining a second flag list.
func printPruneHelp(data []byte) error {
	out, width := terminalOutput()
	palette := theme.New(theme.Dark)

	lines := strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
	for i, line := range lines {
		switch {
		case strings.HasPrefix(line, "Usage:"), line == "Examples:":
			line = palette.Heading().Render(line)
		case strings.HasPrefix(line, "  stagehand "), strings.HasPrefix(line, "       stagehand "):
			line = palette.Text().Foreground(palette.Markup.Code).Render(line)
		case strings.HasPrefix(line, "  -"):
			flag, rest, _ := strings.Cut(line[2:], " ")
			line = "  " + palette.KeyHintStyle().Render(flag) + " " + rest
		}

		lines[i] = ansi.Wrap(line, width, "")
	}

	_, err := fmt.Fprintln(out, fitOutput(strings.Join(lines, "\n"), width))

	return err
}
