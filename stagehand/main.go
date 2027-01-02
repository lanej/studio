package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math/big"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
)

func flags(name string) *flag.FlagSet {
	f := flag.NewFlagSet(name, flag.ContinueOnError)
	f.SetOutput(os.Stderr)

	return f
}

func jsonFlag(args []string) ([]string, bool) {
	result := []string{}
	enabled := false

	for _, arg := range args {
		if arg == "--json" {
			enabled = true
		} else {
			result = append(result, arg)
		}
	}

	return result, enabled
}

func emit(command string, value any, machine bool) error {
	data, err := json.Marshal(exactNumbers(value))
	if err != nil {
		return err
	}

	decoded, err := decodeWire(data)
	if err != nil {
		return err
	}

	if machine {
		return writeJSON(map[string]any{"schema_version": 1, "command": command, "result": exactNumbers(decoded)})
	}

	return show(command, decoded)
}

func (p *policy) result(command string, value any, machine bool) error {
	err := emit(command, value, machine)
	if err == nil && machine {
		p.reported = true
	}

	return err
}

var errBudgetFull = errors.New("configured worktree budget is full")

func (p *policy) app(args []string) (int, error) {
	if len(args) == 0 {
		return p.publicCLI(args)
	}

	if args[0] == "--version" || args[0] == "-v" {
		_, err := fmt.Fprintln(os.Stdout, "stagehand "+version)
		return 0, err
	}

	// Cobra skips empty arguments and flags when searching for a
	// mutating command. Stagehand requires the command to come first.
	if args[0] == "--help" || args[0] == "-h" {
		return p.publicCLI(args[:1])
	}

	if args[0] == "" || strings.HasPrefix(args[0], "-") {
		return 2, fmt.Errorf("expected a command, got %q", args[0])
	}

	command, rest := args[0], args[1:]
	switch command {
	case "internal-migrate-worktree-install":
		return p.migrateWorktreeInstall(rest)
	case "internal-codex-archive-hook":
		return p.codexArchiveHook(rest)
	case "internal-cleanup-inventory":
		return p.cleanupInventory(rest)
	case "internal-cleanup-sessions":
		return 0, cleanupSessionTitles(rest)
	case "internal-cleanup-json":
		return 0, cleanupJSON(rest)
	case "internal-force-path":
		if len(rest) != 1 {
			return 2, errors.New("expected checkout path")
		}

		path, err := canonical(rest[0])
		if err != nil {
			return 2, err
		}

		_, err = fmt.Fprintln(os.Stdout, path)

		return 0, err
	case "internal-registration-check":
		if len(rest) != 3 {
			return 2, errors.New("expected repository, checkout path and HEAD")
		}

		if err := p.checkRegistrationIdentity(rest[0], rest[1], rest[2]); err != nil {
			return 2, err
		}

		return 0, nil
	case "internal-stale-registration":
		return p.staleRegistration(rest)
	case "internal-task-check":
		if len(rest) != 1 {
			return 2, errors.New("expected checkout path")
		}

		forceTaskID := os.Getenv("WORKTREE_MANAGER_FORCE_TASK")
		if id := os.Getenv("WORKTREE_MANAGER_PRUNE_ARCHIVE_TASK"); id != "" {
			eligible, err := p.pruneArchivedOwner(rest[0], id)
			if err != nil {
				return 2, err
			}

			if !eligible || forceTaskID != "" {
				return 1, nil
			}

			forceTaskID = id
		}

		active, err := p.activeAt(rest[0], forceTaskID)
		if err != nil {
			return 2, err
		}

		if active {
			return 1, nil
		}

		return 0, nil
	case "internal-url-allowed":
		if len(rest) != 1 {
			return 2, errors.New("expected URL")
		}

		allowed, err := recoveryAllowed(rest[0])
		if err != nil {
			return 2, err
		}

		if allowed {
			return 0, nil
		}

		return 1, nil
	default:
		return p.publicCLI(args)
	}
}

func (p *policy) statusCommand(args []string) (int, error) {
	args, machine := jsonFlag(args)
	f := flags("status")
	ownerID := f.String("owner-id", "", "inspect tasks with this recorded owner")

	if err := f.Parse(args); err != nil {
		return 2, err
	}

	if f.NArg() != 0 || (*ownerID == "" && f.NFlag() != 0) {
		return 2, errors.New("status accepts only a nonempty --owner-id and --json")
	}

	var err error

	report := map[string]any{"repositories": []any{}, "complete": true}

	if *ownerID == "" {
		report, err = p.repositorySnapshot()
		if err != nil {
			return 1, err
		}
	} else {
		report["owner_id"] = *ownerID
	}

	if err := p.addTaskObservations(report, *ownerID); err != nil {
		return 1, err
	}

	status := 0
	if report["complete"] != true {
		status = 1
	}

	return status, p.result("status", report, machine || currentCaller().detected)
}

func (p *policy) repositorySnapshot() (map[string]any, error) {
	executable, err := os.Executable()
	if err != nil {
		return nil, err
	}
	//nolint:gosec // rationale: Invoke this same trusted executable's compatibility interface, without a shell.
	child := exec.CommandContext(p.ctx, executable, "policy", "status", "--all")
	child.Stderr = os.Stderr
	output, err := child.Output()

	var exited *exec.ExitError
	if err != nil && !errors.As(err, &exited) {
		return nil, err
	}

	decoded, decodeErr := decodeWire(output)
	if decodeErr != nil {
		return nil, errors.Join(err, decodeErr)
	}

	report, valid := decoded.(map[string]any)
	if !valid {
		return nil, errors.New("invalid policy report")
	}

	return report, nil
}

func (p *policy) addTaskObservations(report map[string]any, ownerID string) error {
	tasks, err := loadTasks()
	if err != nil {
		return err
	}

	if ownerID != "" {
		tasks = slices.DeleteFunc(tasks, func(t task) bool { return t.OwnerID != ownerID })
	}

	taskRows, err := p.taskReports(tasks)
	if err != nil {
		return err
	}

	report["tasks"] = taskRows
	if ownerErr := p.observeTaskOwners(taskRows); ownerErr != nil {
		report["owner_observation_error"] = ownerErr.Error()
	}

	for _, row := range taskRows {
		if row["observation"] == "unknown" || row["observation"] == "identity_unverified" {
			report["complete"] = false
		}
	}

	return nil
}

func exactNumbers(value any) any {
	switch typed := value.(type) {
	case json.Number:
		return typed.String()
	case map[string]any:
		for key, item := range typed {
			typed[key] = exactNumbers(item)
		}

		return typed
	case []any:
		for i, item := range typed {
			typed[i] = exactNumbers(item)
		}

		return typed
	case string:
		return gitText(typed)
	case nil, gitText, bool, float64:
		return value
	default:
		return value
	}
}

func (p *policy) limits(args []string) (int, error) {
	args, machine := jsonFlag(args)
	f := flags("limits")
	global := f.Bool("global", false, "global budgets")
	repo := f.String("repo", ".", "repository")
	count := f.String("max-worktrees", "", "count or off")

	size := f.String("max-bytes", "", "bytes or off")
	if err := f.Parse(args); err != nil {
		return 2, err
	}

	if f.NArg() != 0 {
		return 2, errors.New("unexpected limits arguments")
	}

	supplied := map[string]bool{}

	f.Visit(func(value *flag.Flag) { supplied[value.Name] = true })

	changes := []struct {
		local, global, value string
		number               *big.Int
	}{}
	for _, field := range []struct {
		name, local, global, value string
		bytes                      bool
	}{{"max-worktrees", "worktree.limit", "max_worktrees", *count, false}, {"max-bytes", "worktree.maxBytes", "max_bytes", *size, true}} {
		if !supplied[field.name] {
			continue
		}

		var (
			number *big.Int
			err    error
		)

		if field.value != "off" {
			if field.bytes {
				number, err = parseSize(field.value)
			} else {
				number, err = parseNumber(field.value)
			}
		}

		if err != nil {
			return 2, err
		}

		changes = append(changes, struct {
			local, global, value string
			number               *big.Int
		}{field.local, field.global, field.value, number})
	}

	if *global {
		if supplied["repo"] {
			return 2, errors.New("--global excludes --repo")
		}

		current, err := readLimits()
		if err != nil {
			return 1, err
		}

		for _, change := range changes {
			if change.number == nil {
				delete(current, change.global)
			} else {
				current[change.global] = change.number
			}
		}

		if len(changes) > 0 {
			root, dirErr := registryDir()
			if dirErr != nil {
				return 1, dirErr
			}

			if writeErr := atomicJSON(filepath.Join(filepath.Dir(root), "config.json"), current); writeErr != nil {
				return 1, writeErr
			}
		}

		return 0, p.result("limits", current, machine)
	}

	common, err := p.commonAt(*repo)
	if err != nil {
		return 1, err
	}

	for index, change := range changes {
		if change.number == nil {
			_, err = p.git(common, false, "config", "--local", "--unset-all", change.local)

			var exited *exec.ExitError
			if errors.As(err, &exited) && exited.ExitCode() == 5 {
				err = nil
			}
		} else {
			_, err = p.git(common, false, "config", "--local", change.local, change.value)
		}

		if err != nil {
			return 1, fmt.Errorf("setting %s failed after %d completed changes; inspect current limits: %w", change.local, index, err)
		}
	}

	countLimit, err := p.localLimit(common, "worktree.limit", false)
	if err != nil {
		return 1, err
	}

	byteLimit, err := p.localLimit(common, "worktree.maxBytes", true)
	if err != nil {
		return 1, err
	}

	return 0, p.result("limits", map[string]any{"repository": gitText(common), "max_worktrees": countLimit, "max_bytes": byteLimit}, machine)
}

// Parse errors can occur before Cobra reaches the output flag. Keep their
// envelope consistent with the requested mode regardless of argument order.
func machineOutput(command string, args []string) bool {
	if command != "config" {
		return contains(args, "--json") || (currentCaller().detected && contains([]string{"create", "start", "finish", "status"}, command))
	}

	machine := false

	for _, arg := range args {
		if arg == "--" {
			break
		}

		if arg == "--json" {
			machine = true
		} else if value, ok := strings.CutPrefix(arg, "--json="); ok {
			if parsed, err := strconv.ParseBool(value); err == nil {
				machine = parsed
			}
		}
	}

	return machine
}

func entry() int {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	p := &policy{ctx: ctx, archiveSessions: codexSQLiteSessionRepository{}, codexOwners: codexAppServerOwnerObserver{}}

	status, err := p.app(os.Args[1:])
	machine := len(os.Args) > 1 && machineOutput(os.Args[1], os.Args[2:])

	if err != nil && !p.reported && machine && os.Args[1] != "policy" && !strings.HasPrefix(os.Args[1], "internal-") {
		code, outcome := "operation_failed", "unconfirmed"
		if status == 2 {
			code, outcome = "invalid_arguments", "rejected"
		}

		if errors.Is(err, errBudgetFull) {
			code, outcome = "budget_full", "blocked"
		}

		if printErr := writeJSON(map[string]any{"schema_version": 1, "command": os.Args[1], "error": map[string]string{"code": code, "outcome": outcome, "message": err.Error()}}); printErr != nil {
			return 1
		}
	}

	if err != nil {
		if _, printErr := fmt.Fprintln(os.Stderr, "stagehand:", err); printErr != nil {
			return 1
		}

		if status == 0 {
			status = 1
		}
	}

	return status
}
func main() { os.Exit(entry()) }
