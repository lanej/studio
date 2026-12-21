package main

import (
	"bufio"
	"bytes"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
)

//go:embed internal/cleanup.sh
var cleanupEngine []byte

type settings struct {
	ArchiveCleanup              archiveSettings `json:"archive_cleanup"`
	RecoveryAllowedGitHubOwners []string        `json:"recovery_allowed_github_owners"`
}

var (
	ownerPattern       = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)
	recoveryURLPattern = regexp.MustCompile(`^(?:https://github[.]com/|git@github[.]com:|ssh://git@github[.]com(?::22)?/)([a-z0-9][a-z0-9-]*)/[a-z0-9][a-z0-9._-]*$`)
)

func readSettings() (settings, error) {
	path := os.Getenv("STAGEHAND_CONFIG")
	if path == "" {
		path = os.Getenv("WORKTREE_CONFIG")
	}

	explicitPath := path != ""

	var previousPath string

	if path == "" {
		root := os.Getenv("XDG_CONFIG_HOME")
		if root == "" {
			home, err := os.UserHomeDir()
			if err != nil {
				return settings{}, err
			}

			root = filepath.Join(home, ".config")
		}

		path = filepath.Join(root, "stagehand", "config.json")
		previousPath = filepath.Join(root, "worktree-manager", "config.json")
	}
	//nolint:gosec // rationale: This is an explicit caller-owned configuration file.
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) && !explicitPath {
		data, err = os.ReadFile(previousPath) //nolint:gosec // rationale: This is the previous user configuration path.
		if errors.Is(err, os.ErrNotExist) {
			return settings{}, nil
		}
	}

	if err != nil {
		return settings{}, err
	}

	var config settings

	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()

	if err = decoder.Decode(&config); err != nil {
		return settings{}, err
	}

	for _, owner := range config.RecoveryAllowedGitHubOwners {
		if !ownerPattern.MatchString(owner) {
			return settings{}, fmt.Errorf("invalid approved GitHub owner: %q", owner)
		}
	}

	if _, err := archiveGrace(config.ArchiveCleanup); err != nil {
		return settings{}, err
	}

	return config, nil
}

func recoveryAllowed(raw string) (bool, error) {
	config, err := readSettings()
	if err != nil {
		return false, err
	}

	match := recoveryURLPattern.FindStringSubmatch(strings.ToLower(raw))
	if match == nil {
		return false, nil
	}

	return contains(config.RecoveryAllowedGitHubOwners, match[1]), nil
}

type cleanupRequest struct {
	Args         []string
	Capture      bool
	Registered   []string // Preview pairs: common Git directory and optional sole checkout.
	Repositories []string
	ForceTaskID  string
	Candidates   []string
	Stale        []string
	Archived     []string
}
type cleanupResult struct {
	Diagnostics []byte
	Output      []byte
	Status      int
	Removed     []string
	Missing     []gitText
}

func (p *policy) runCleanup(request cleanupRequest) (result cleanupResult, resultErr error) {
	stage, err := os.MkdirTemp("", "worktree-engine-")
	if err != nil {
		return result, err
	}
	defer func() { resultErr = errors.Join(resultErr, os.RemoveAll(stage)) }()

	script := filepath.Join(stage, "cleanup.sh")
	if err = os.WriteFile(script, cleanupEngine, 0o600); err != nil {
		return result, err
	}

	executable, err := os.Executable()
	if err != nil {
		return result, err
	}

	env, err := p.repositoryEnvironment()
	if err != nil {
		return result, err
	}

	filtered := []string{}

	for _, value := range env {
		key, _, _ := strings.Cut(value, "=")
		if !strings.HasPrefix(key, "WORKTREE_MANAGER_") && key != "TMPDIR" {
			filtered = append(filtered, value)
		}
	}

	if request.ForceTaskID != "" {
		filtered = append(filtered, "WORKTREE_MANAGER_FORCE_TASK="+request.ForceTaskID)
	}

	if p.archiveHookOwner != "" {
		filtered = append(filtered, "WORKTREE_MANAGER_ARCHIVE_HOOK_OWNER="+p.archiveHookOwner)
	}

	if p.finishParent > 0 {
		filtered = append(filtered, fmt.Sprintf("WORKTREE_MANAGER_FINISH_PARENT=%d", p.finishParent))
	}

	filtered = append(filtered, "WORKTREE_MANAGER_EXECUTABLE="+executable, "TMPDIR="+stage)

	for _, field := range []struct {
		name  string
		paths []string
	}{
		{"REGISTERED", request.Registered},
		{"REPOSITORIES", request.Repositories},
		{"CANDIDATES", request.Candidates},
		{"STALE_CANDIDATES", request.Stale},
		{"PRUNE_ARCHIVED", request.Archived},
	} {
		if field.paths == nil {
			continue
		}

		path := filepath.Join(stage, field.name)

		data := []byte{}
		for _, item := range field.paths {
			data = append(data, []byte(item)...)
			data = append(data, 0)
		}

		if err = os.WriteFile(path, data, 0o600); err != nil {
			return result, err
		}

		filtered = append(filtered, "WORKTREE_MANAGER_"+field.name+"="+path)
	}

	receipts := filepath.Join(stage, "receipts")
	if err = os.WriteFile(receipts, nil, 0o600); err != nil {
		return result, err
	}

	filtered = append(filtered, "WORKTREE_MANAGER_RECEIPTS="+receipts)

	// Only the initial --all inventory may skip vanished registrations.
	// A checkout lost during the locked apply pass still fails its recheck.
	registered := request.Registered != nil

	missing := filepath.Join(stage, "missing")
	if registered {
		if err = os.WriteFile(missing, nil, 0o600); err != nil {
			return result, err
		}

		filtered = append(filtered, "WORKTREE_MANAGER_MISSING="+missing)
	}

	//nolint:gosec // rationale: Execute only embedded shell source with caller input in separate argv entries.
	child := exec.CommandContext(p.ctx, "/bin/bash", append([]string{script}, request.Args...)...)
	child.Env = filtered
	child.Stderr = os.Stderr
	child.Stdin = os.Stdin
	child.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	child.Cancel = func() error { return syscall.Kill(-child.Process.Pid, syscall.SIGKILL) }

	var output, diagnostics bytes.Buffer
	if request.Capture {
		child.Stderr = io.MultiWriter(os.Stderr, &diagnostics)
		child.Stdout = &output
	} else {
		child.Stdout = os.Stdout
	}

	runErr := child.Run()
	result.Output = output.Bytes()
	result.Diagnostics = diagnostics.Bytes()

	var exited *exec.ExitError
	if errors.As(runErr, &exited) {
		result.Status = max(1, exited.ExitCode())
	} else if runErr != nil {
		return result, runErr
	}

	if registered {
		paths, readErr := nulFields(missing)
		if readErr != nil {
			return result, readErr
		}

		for _, path := range paths {
			result.Missing = append(result.Missing, gitText(path))
		}
	}

	result.Removed, err = nulFields(receipts)

	return result, err
}

// Only trust a fresh reconciliation, never the registry's stored inventory.
// Leave bare repositories and nonstandard layouts to normal discovery.
func soleCheckout(record map[string]any, common string) string {
	state, err := asInventory(record)
	if err != nil || state.LinkedCount != 0 || len(state.Worktrees) != 1 || state.Worktrees[0]["bare"] == true {
		return ""
	}

	primary, ok := state.Worktrees[0]["worktree"].(gitText)
	if !ok || filepath.Join(string(primary), ".git") != common || verifyInventoryOwnership(string(primary)) != nil {
		return ""
	}

	return string(primary)
}

func (p *policy) prune(args []string) (int, error) { return p.pruneTarget(args, nil) }
func (p *policy) pruneTarget(args []string, finishing *task) (status int, resultErr error) {
	cleanArgs, options, parseErr := pruneArguments(args)
	if parseErr != nil {
		return 2, parseErr
	}

	machine, all, apply := options.machine, options.all, options.apply

	if contains(cleanArgs, "-h") || contains(cleanArgs, "--help") {
		result, err := p.runCleanup(cleanupRequest{Args: []string{"-h"}})
		return result.Status, err
	}

	config, configErr := readSettings()
	if configErr != nil {
		return 1, configErr
	}

	var archived map[string]pruneArchiveCandidate

	if finishing == nil && !options.force && !contains(cleanArgs, "--wip-push") &&
		!contains(cleanArgs, "--accept-dirty") && !contains(cleanArgs, "--accept-ignored") {
		var archiveErr error

		archived, archiveErr = p.pruneArchivedCandidates(config.ArchiveCleanup)
		if errors.Is(archiveErr, errArchiveIndexUnavailable) {
			if _, printErr := fmt.Fprintln(os.Stderr, "Retaining protected Codex tasks:", archiveErr); printErr != nil {
				return 1, printErr
			}
		} else if archiveErr != nil {
			return 1, archiveErr
		}
	}

	if p.archiveHookOwner != "" {
		// A hook may remove only a checkout with an exact archived task pin.
		if _, eligible := archived[options.target]; !eligible {
			return 0, nil
		}
	}

	archiveFields := archiveCandidateFields(archived)

	var registered []string

	var staleRepositories []staleRepository

	if all {
		registered = []string{}

		records, err := p.records()
		if err != nil {
			return 1, err
		}

		for _, record := range records {
			if common, ok := record["common_gitdir"].(gitText); ok {
				if record["available"] != true && !contains(cleanArgs, "--wip-push") && !contains(cleanArgs, "--min-size") {
					if stale, eligible := inspectStaleRepository(string(common)); eligible {
						staleRepositories = append(staleRepositories, stale)

						continue
					}
				}

				registered = append(registered, string(common), soleCheckout(record, string(common)))
			} else {
				return 1, errors.New("registry contains an unidentified repository; inspect policy status --all")
			}
		}
	}

	var forcedTask task

	if finishing != nil {
		forcedTask = *finishing
	} else if options.force && options.target != "" {
		_, statErr := os.Lstat(options.target)
		if !errors.Is(statErr, os.ErrNotExist) {
			selected, err := p.selectForceTask(options.target)
			if err != nil {
				return 1, err
			}

			forcedTask = selected
		}
	}

	if !apply && !machine {
		result, err := p.runCleanup(cleanupRequest{Args: cleanArgs, Registered: registered, ForceTaskID: forcedTask.ID, Archived: archiveFields})
		staleRows, staleErr := processStaleRepositories(staleRepositories, false)

		return result.Status, errors.Join(err, staleErr, showStaleRepositories(staleRows, len(result.Missing)))
	}

	previewArgs := append([]string{"--json"}, cleanArgs...)

	preview, err := p.runCleanup(cleanupRequest{Args: previewArgs, Capture: true, Registered: registered, ForceTaskID: forcedTask.ID, Archived: archiveFields})
	data, code := preview.Output, preview.Status

	if err != nil {
		return 1, err
	}

	decoded, decodeErr := decodeWire(data)
	if decodeErr != nil {
		return 1, fmt.Errorf("cleanup did not produce a complete report (exit %d): %w", code, decodeErr)
	}

	report, validReport := decoded.(map[string]any)
	if !validReport {
		return 1, errors.New("invalid cleanup report")
	}

	if len(preview.Missing) > 0 {
		report["missing_repositories"] = preview.Missing
	}

	if !apply {
		if len(staleRepositories) > 0 {
			staleRows, staleErr := processStaleRepositories(staleRepositories, false)
			if staleErr != nil {
				return 1, staleErr
			}

			report["stale_repositories"] = staleRows
		}

		report["complete"] = code == 0
		report["outcome"] = "preview"
		report["inspection_diagnostics"] = gitText(preview.Diagnostics)

		return code, p.result("prune", report, true)
	}

	paths, ok := report["repositories"].([]any)
	if !ok {
		return 1, errors.New("missing cleanup repository list")
	}

	commonToPrimary := map[string]string{}

	for _, item := range paths {
		primary, validPath := item.(string)
		if !validPath {
			return 1, errors.New("invalid cleanup repository path")
		}

		common, commonErr := p.commonAt(primary)
		if commonErr != nil {
			return 1, commonErr
		}

		commonToPrimary[common] = primary
	}

	commons := []string{}
	for common := range commonToPrimary {
		commons = append(commons, common)
	}

	sort.Strings(commons)

	releases := []func() error{}
	defer func() {
		for i := len(releases) - 1; i >= 0; i-- {
			resultErr = errors.Join(resultErr, releases[i]())
		}
	}()

	available := []string{}
	lockProblems := []string{}

	for _, common := range commons {
		release, lockErr := operationLock(common)
		if lockErr != nil {
			lockProblems = append(lockProblems, common+": "+lockErr.Error())
			continue
		}

		releases = append(releases, release)
		available = append(available, commonToPrimary[common])
	}

	rows, validRows := report["worktrees"].([]any)
	if !validRows {
		return 1, errors.New("missing cleanup rows")
	}

	candidates := []string{}
	staleCandidates := []string{}

	for _, item := range rows {
		row, valid := item.(map[string]any)
		if !valid {
			return 1, errors.New("invalid cleanup row")
		}

		action, valid := row["action"].(string)
		if !valid {
			return 1, errors.New("missing cleanup action")
		}

		if removalAction(action) {
			path, pathOK := row["path"].(string)
			if !pathOK {
				return 1, errors.New("missing checkout path")
			}

			if action == "remove-registration" {
				head, validHead := row["registration_head"].(string)
				if !validHead || head == "" {
					return 1, errors.New("missing stale registration HEAD")
				}

				staleCandidates = append(staleCandidates, path, head)
			} else {
				candidates = append(candidates, path)
			}
		}
	}

	applyArgs := append([]string{"-y"}, cleanArgs...)

	applied, err := p.runCleanup(cleanupRequest{Args: applyArgs, Capture: machine, Repositories: available, Candidates: candidates, Stale: staleCandidates, ForceTaskID: forcedTask.ID, Archived: archiveFields})
	if err != nil {
		return 1, err
	}

	if forcedTask.ID != "" && contains(applied.Removed, string(forcedTask.Path)) {
		if finishErr := finishRemovedTask(&forcedTask); finishErr != nil {
			lockProblems = append(lockProblems, "removed checkout; could not finish task "+forcedTask.ID+": "+finishErr.Error())
		}
	}

	for _, path := range applied.Removed {
		if candidate, ok := archived[path]; ok {
			if finishErr := finishRemovedTask(&candidate.task); finishErr != nil {
				lockProblems = append(lockProblems, "removed archived checkout; could not finish task "+candidate.task.ID+": "+finishErr.Error())
			}
		}
	}

	for _, common := range commons {
		if _, reconcileErr := p.reconcile(common); reconcileErr != nil {
			lockProblems = append(lockProblems, common+": "+reconcileErr.Error())
		}
	}

	staleRows, staleErr := processStaleRepositories(staleRepositories, true)
	if staleErr != nil {
		lockProblems = append(lockProblems, staleErr.Error())
	}

	if len(staleRows) > 0 {
		report["stale_repositories"] = staleRows
	}

	status = max(code, applied.Status)
	if len(lockProblems) > 0 {
		status = 1
	}

	if !machine {
		if err := showStaleRepositories(staleRows, len(preview.Missing)); err != nil {
			return 1, err
		}

		for _, problem := range lockProblems {
			if _, printErr := fmt.Fprintln(os.Stderr, "Retaining repository:", problem); printErr != nil {
				return 1, printErr
			}
		}

		return status, nil
	}

	for _, item := range rows {
		row, ok := item.(map[string]any)
		if !ok {
			return 1, errors.New("invalid cleanup row")
		}

		action, validAction := row["action"].(string)
		if !validAction {
			return 1, errors.New("missing cleanup action")
		}

		row["outcome"] = "not_attempted"

		if !removalAction(action) {
			continue
		}

		path, ok := row["path"].(string)
		if !ok {
			return 1, errors.New("missing checkout path")
		}

		repository, ok := row["repository"].(string)
		if !ok {
			return 1, errors.New("missing repository path")
		}

		common, commonErr := p.commonAt(repository)
		if commonErr != nil {
			row["outcome"] = "unknown"
			status = 1

			continue
		}

		inventory, inventoryErr := p.inventory(common)
		if inventoryErr != nil {
			row["outcome"] = "unknown"
			status = 1

			continue
		}

		registered := false

		for _, checkout := range inventory.Worktrees {
			if candidate, ok := checkout["worktree"].(gitText); ok && string(candidate) == path {
				registered = true
				break
			}
		}

		_, statErr := os.Lstat(path)

		removed := contains(applied.Removed, path)
		if !registered && errors.Is(statErr, os.ErrNotExist) && removed {
			row["outcome"] = "removed"
		} else if registered && !removed && (statErr == nil || action == "remove-registration" && errors.Is(statErr, os.ErrNotExist)) {
			row["outcome"] = "retained"
		} else {
			row["outcome"] = "unknown"
			status = 1
		}
	}

	if finishing != nil {
		if len(lockProblems) > 0 {
			return 1, errors.New(strings.Join(lockProblems, ", "))
		}

		for _, item := range rows {
			row, valid := item.(map[string]any)
			if !valid {
				return 1, errors.New("invalid cleanup row")
			}

			if row["path"] != string(finishing.Path) {
				continue
			}

			if row["outcome"] == "removed" && forcedTask.State == taskRemoved && status == 0 {
				*finishing = forcedTask
				return 0, nil
			}

			if !removalAction(fmt.Sprint(row["action"])) {
				return 1, fmt.Errorf("checkout retained: %v", row["reason"])
			}
		}

		return 1, errors.New("checkout removal could not be confirmed")
	}

	report["outcome"] = "applied"
	report["complete"] = status == 0
	report["mutation_log"] = gitText(applied.Output)
	report["mutation_diagnostics"] = gitText(applied.Diagnostics)
	report["mutation_errors"] = lockProblems

	return status, p.result("prune", report, true)
}

func removalAction(action string) bool {
	return action == "remove" || action == "force-remove" || action == "wip-push" || action == "remove-registration"
}

type pruneOptions struct {
	target                     string
	force, machine, all, apply bool
}

func pruneArguments(args []string) ([]string, pruneOptions, error) {
	options := []string{}
	operands := []string{}

	var settings pruneOptions

	selectedPath := false
	values := map[string]bool{"-a": true, "-b": true, "--worktree": true, "--min-size": true, "--conflict-files": true}
	switches := map[string]bool{"--refresh": true, "--wip-push": true, "--accept-dirty": true, "--accept-ignored": true, "--accept-unmerged": true, "--accept-recent": true, "--integrated": true, "--help": true, "-h": true}

	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			operands = append(operands, args[i+1:]...)
			break
		}

		switch arg {
		case "--json":
			settings.machine = true
		case "--all":
			settings.all = true
		case "--force":
			options = append(options, arg)
			settings.force = true
		case "--apply", "-y":
			settings.apply = true
		default:
			if values[arg] {
				if i+1 >= len(args) {
					return nil, settings, fmt.Errorf("%s needs a value", arg)
				}

				i++

				options = append(options, arg, args[i])
				if arg == "--worktree" {
					settings.target = args[i]
					selectedPath = true
				}
			} else if switches[arg] {
				options = append(options, arg)
			} else if strings.HasPrefix(arg, "--") {
				key, value, hasValue := strings.Cut(arg, "=")
				if !hasValue || !values[key] {
					return nil, settings, fmt.Errorf("unknown prune option: %s", arg)
				}

				options = append(options, key, value)
				if key == "--worktree" {
					settings.target = value
					selectedPath = true
				}
			} else if strings.HasPrefix(arg, "-") && len(arg) > 1 {
				for j := 1; j < len(arg); j++ {
					switch arg[j] {
					case 'y':
						settings.apply = true
					case 'h':
						options = append(options, "-h")
					case 'a', 'b':
						key := "-" + string(arg[j])

						value := arg[j+1:]
						if value == "" {
							if i+1 >= len(args) {
								return nil, settings, fmt.Errorf("%s needs a value", key)
							}

							i++
							value = args[i]
						}

						options = append(options, key, value)
						j = len(arg)
					default:
						return nil, settings, fmt.Errorf("unknown prune option: %s", arg)
					}
				}
			} else {
				operands = append(operands, arg)
			}
		}
	}

	if len(operands) > 1 || (settings.all && (len(operands) > 0 || selectedPath)) || (selectedPath && len(operands) > 0) {
		return nil, settings, errors.New("choose one of ROOT, --all or --worktree PATH")
	}

	if len(operands) > 0 {
		options = append(options, "--")
		options = append(options, operands...)
	}

	return options, settings, nil
}

func cleanupInventoryCommon(path string) (string, error) {
	directory, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}

	directory, err = filepath.Abs(directory)
	if err != nil {
		return "", err
	}

	for {
		marker := filepath.Join(directory, ".git")
		if _, statErr := os.Lstat(marker); statErr == nil {
			return inspectDiscoveryRepository(marker, false)
		} else if !errors.Is(statErr, os.ErrNotExist) {
			return "", statErr
		}

		if bareRepositoryCandidate(directory) {
			return inventoryCommonDirectory(directory)
		}

		parent := filepath.Dir(directory)
		if directory == parent {
			return "", fmt.Errorf("no Git repository at %s", path)
		}

		directory = parent
	}
}

func (p *policy) cleanupInventory(args []string) (int, error) {
	if len(args) != 2 || (args[0] != "identity" && args[0] != "registered" && args[0] != "list") {
		return 2, errors.New("expected inventory operation and repository path")
	}

	common, err := cleanupInventoryCommon(args[1])
	if err != nil {
		// Exit 3 distinguishes a vanished registry path from missing files
		// inside a repository or a broken symlink to a different location.
		pathErr, ok := errors.AsType[*os.PathError](err)
		if args[0] == "registered" && ok && pathErr.Op == "lstat" && errors.Is(pathErr, os.ErrNotExist) &&
			filepath.IsAbs(args[1]) && filepath.Clean(args[1]) == args[1] && within(args[1], pathErr.Path) {
			return 3, nil
		}

		return 1, err
	}

	state, err := p.inventory(common)
	if err != nil {
		return 1, err
	}

	out := bufio.NewWriter(os.Stdout)
	if args[0] != "list" {
		if _, writeErr := fmt.Fprintf(out, "%s%c%s%c", common, 0, state.Worktrees[0]["worktree"], 0); writeErr != nil {
			return 1, writeErr
		}

		return 0, out.Flush()
	}

	for _, row := range state.Worktrees {
		for _, key := range []string{"worktree", "HEAD", "locked", "prunable"} {
			if value, exists := row[key]; exists {
				field := key
				if text, ok := value.(gitText); ok {
					field += " " + string(text)
				}

				if _, writeErr := fmt.Fprintf(out, "%s%c", field, 0); writeErr != nil {
					return 1, writeErr
				}
			}
		}

		if writeErr := out.WriteByte(0); writeErr != nil {
			return 1, writeErr
		}
	}

	return 0, out.Flush()
}
