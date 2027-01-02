package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

type taskState string

const (
	taskCreating  taskState = "creating"
	taskActive    taskState = "active"
	taskFinished  taskState = "finished" // Legacy records may still have a checkout.
	taskRemoved   taskState = "removed"
	taskFailed    taskState = "failed"
	taskUncertain taskState = "uncertain"
)

type task struct {
	ArchiveRetired bool       `json:"archive_retired,omitempty"`
	ID             string     `json:"id"`
	Agent          string     `json:"agent,omitempty"`
	OwnerID        string     `json:"owner_id,omitempty"`
	Common         gitText    `json:"common_gitdir"`
	GitDir         gitText    `json:"gitdir"`
	Path           gitText    `json:"path"`
	Branch         gitText    `json:"branch"`
	State          taskState  `json:"state"`
	CreatedAt      time.Time  `json:"created_at"`
	FinishedAt     *time.Time `json:"finished_at,omitempty"`
	Error          string     `json:"error,omitempty"`
}

var taskIDPattern = regexp.MustCompile(`^[a-f0-9]{32}$`)

func (t task) protected() (bool, error) {
	switch t.State {
	case taskCreating, taskActive, taskUncertain:
		return true, nil
	case taskFinished, taskRemoved, taskFailed:
		return false, nil
	default:
		return false, fmt.Errorf("invalid task state %q for %s", t.State, t.ID)
	}
}

func tasksDir() (string, error) {
	root, err := registryDir()
	if err != nil {
		return "", err
	}

	return filepath.Join(filepath.Dir(filepath.Dir(root)), "worktree-manager", "tasks"), nil
}

func saveTask(t task) error {
	if !taskIDPattern.MatchString(t.ID) {
		return errors.New("invalid task ID")
	}

	root, err := tasksDir()
	if err != nil {
		return err
	}

	return atomicJSON(filepath.Join(root, t.ID+".json"), t)
}

func loadTasks() ([]task, error) {
	root, err := tasksDir()
	if err != nil {
		return nil, err
	}

	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return []task{}, nil
	}

	if err != nil {
		return nil, err
	}

	result := []task{}

	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		//nolint:gosec // rationale: Read a record in the caller-owned state directory.
		data, readErr := os.ReadFile(filepath.Join(root, entry.Name()))
		if readErr != nil {
			return nil, readErr
		}

		var t task
		if decodeErr := json.Unmarshal(data, &t); decodeErr != nil {
			return nil, decodeErr
		}

		if !taskIDPattern.MatchString(t.ID) || entry.Name() != t.ID+".json" || t.Common == "" || t.Path == "" {
			return nil, fmt.Errorf("invalid task record: %s", entry.Name())
		}

		if _, stateErr := t.protected(); stateErr != nil {
			return nil, stateErr
		}

		result = append(result, t)
	}

	return result, nil
}

func (p *policy) workingGit(directory string, args ...string) ([]byte, error) {
	env, err := p.repositoryEnvironment()
	if err != nil {
		return nil, err
	}
	//nolint:gosec // rationale: A caller-selected repository and Git arguments are passed separately, without a shell.
	child := exec.CommandContext(p.ctx, "git", append([]string{"-C", directory}, args...)...)
	child.Env = env

	var stderr bytes.Buffer

	child.Stderr = &stderr

	output, err := child.Output()
	if err != nil {
		return output, fmt.Errorf("%s: %w", strings.TrimSpace(stderr.String()), err)
	}

	return output, nil
}

func (p *policy) commonAt(directory string) (string, error) {
	output, err := p.workingGit(directory, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return "", err
	}

	return canonical(strings.TrimSuffix(string(output), "\n"))
}

func (p *policy) gitDirAt(directory string) (string, error) {
	output, err := p.workingGit(directory, "rev-parse", "--absolute-git-dir")
	if err != nil {
		return "", err
	}

	return canonical(strings.TrimSuffix(string(output), "\n"))
}

func operationLock(directory string) (func() error, error) {
	directory = filepath.Clean(directory)
	if info, err := os.Stat(directory); err != nil {
		return nil, err
	} else if !info.IsDir() {
		return nil, errors.New("repository directory is unavailable")
	}

	root := filepath.Join(directory, "worktree-manager")
	if err := os.MkdirAll(root, 0o750); err != nil {
		return nil, err
	}
	//nolint:gosec // rationale: The advisory lock is inside the explicitly selected repository, not a remote input path.
	file, err := os.OpenFile(filepath.Join(root, "operation.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}

	if err = syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return nil, errors.Join(errors.New("another worktree mutation is running; retry after it finishes"), err, file.Close())
	}

	return func() error { return errors.Join(syscall.Flock(int(file.Fd()), syscall.LOCK_UN), file.Close()) }, nil
}

const registrationMarker = "worktree-manager-task.json"

func registrationOwner(directory string) (string, error) {
	//nolint:gosec // rationale: The token lives in the already resolved native Git registration, not in checkout files.
	data, err := os.ReadFile(filepath.Join(directory, registrationMarker))
	if err != nil {
		return "", err
	}

	var record struct {
		ID string `json:"id"`
	}
	if err = json.Unmarshal(data, &record); err != nil {
		return "", err
	}

	if !taskIDPattern.MatchString(record.ID) {
		return "", errors.New("invalid task registration token")
	}

	return record.ID, nil
}

func pinRegistration(directory, id string) error {
	owner, err := registrationOwner(directory)
	if err == nil {
		if owner != id {
			return errors.New("git registration already belongs to another task")
		}

		return nil
	}

	if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	return atomicJSON(filepath.Join(directory, registrationMarker), map[string]string{"id": id})
}

// Task state is bookkeeping, not an eligibility veto for explicit force.
func (p *policy) selectForceTask(repo, path string) (task, error) {
	common, err := p.commonAt(repo)
	if err != nil {
		return task{}, err
	}

	dir, err := staleRegistrationDirectory(common, path)
	if err != nil {
		return task{}, err
	}

	owner, err := registrationOwner(dir)
	if errors.Is(err, os.ErrNotExist) {
		return task{}, nil
	}

	if err != nil {
		return task{}, err
	}

	tasks, err := loadTasks()
	if err != nil {
		return task{}, err
	}

	for _, candidate := range tasks {
		if candidate.ID == owner && string(candidate.GitDir) == dir && string(candidate.Common) == common &&
			(candidate.State == taskActive || candidate.ArchiveRetired) {
			candidate.Path = gitText(path)

			return candidate, nil
		}
	}

	return task{}, nil
}

func (p *policy) activeAt(path, forceTaskID string) (bool, error) {
	tasks, err := loadTasks()
	if err != nil {
		return false, err
	}

	return p.activeAmong(tasks, path, forceTaskID, p.observedTaskPath, nil)
}

func (p *policy) activeAmong(tasks []task, path, forceTaskID string, taskPath func(task) (string, error), match *task) (bool, error) {
	path, err := canonical(path)
	if err != nil {
		return false, err
	}

	var gitdir, common, owner, lockToken string

	inspected := false
	forceTargetVerified := false

	for _, t := range tasks {
		protected, stateErr := t.protected()
		if stateErr != nil {
			return false, stateErr
		}

		if !protected && !t.ArchiveRetired {
			continue
		}

		if !inspected {
			gitdir, err = p.gitDirAt(path)
			if err != nil {
				if string(t.Path) == path {
					if match != nil {
						*match = t
					}

					return true, nil
				}

				return false, err
			}

			common, err = p.commonAt(path)
			if err != nil {
				return false, err
			}

			owner, err = registrationOwner(gitdir)
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				return false, err
			}
			//nolint:gosec // rationale: A native Git lock is secondary identity evidence after an interrupted creation.
			reason, readErr := os.ReadFile(filepath.Join(gitdir, "locked"))
			if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
				return false, readErr
			}

			lockToken = strings.TrimSpace(string(reason))
			inspected = true
		}

		if forceTaskID == t.ID && owner == t.ID && gitdir == string(t.GitDir) && common == string(t.Common) &&
			(t.State == taskActive || (t.State == taskFinished && t.ArchiveRetired)) {
			if backlinkErr := verifyRegistrationBacklink(gitdir, path); backlinkErr != nil {
				return true, backlinkErr
			}

			forceTargetVerified = true

			continue
		}

		related := owner == t.ID || lockToken == "worktree-manager:"+t.ID ||
			(t.GitDir == "" && common == string(t.Common)) ||
			(owner == "" && t.GitDir != "" && gitdir == string(t.GitDir))
		if !related {
			nested, pathErr := taskPath(t)
			if pathErr != nil {
				return false, pathErr
			}

			// Removing an ancestor would also discard every nested checkout.
			related = nested != path && within(nested, path)
		}

		if !related {
			continue
		}

		// Archive metadata can fail independently; consult it only for a task that can protect this path.
		if t.ArchiveRetired && !protected {
			protected, stateErr = p.archiveProtected(t)
			if stateErr != nil {
				return true, stateErr
			}
		}

		if protected {
			if match != nil {
				*match = t
			}

			return true, nil
		}
	}

	if forceTaskID != "" && !forceTargetVerified {
		return true, errors.New("selected task registration or state changed")
	}

	return false, nil
}

func (p *policy) observedTaskPath(t task) (string, error) {
	reports, err := p.taskReports([]task{t})
	if err != nil {
		return "", err
	}

	// Keep the recorded location when observation cannot establish a move.
	candidate := t.Path

	for _, report := range reports {
		if observed, valid := report["observed_path"].(gitText); valid {
			candidate = observed
		}
	}

	return canonical(string(candidate))
}

func within(path, root string) bool {
	return path == root || strings.HasPrefix(path, root+string(filepath.Separator))
}

func finishOutputFlags(args []string) (remaining []string, machine, compact bool) {
	args, machine = jsonFlag(args)
	verbose := false

	for index, arg := range args {
		if arg == "--" {
			remaining = append(remaining, args[index:]...)
			break
		}

		if arg == "--verbose" {
			verbose = true
		} else {
			remaining = append(remaining, arg)
		}
	}

	detected := currentCaller().detected

	return remaining, machine || detected, !verbose
}

func (p *policy) taskResult(command string, t task, machine, compact bool) error {
	if !compact {
		return p.result(command, t, machine)
	}

	result := map[string]any{"path": t.Path, "branch": t.Branch, "state": t.State, "agent": t.Agent}
	if t.OwnerID != "" {
		result["owner_id"] = t.OwnerID
	}

	if t.Error != "" {
		result["error"] = t.Error
	}

	return p.result(command, result, machine)
}

type allocationPrune struct {
	common, source, destination, cwd string
	global                           bool
}

func (r *allocationPrune) plan(full []budgetCheck) bool {
	for _, check := range full {
		if check.maximum.Sign() == 0 {
			return false
		}

		r.global = r.global || check.global
	}

	return true
}

func (p *policy) create(command string, args []string) (int, error) {
	var recovery allocationPrune

	status, err := p.tryCreate(command, args, &recovery)
	if err != nil || recovery.common == "" {
		return status, err
	}

	// Prune acquires repository locks in its own order. Retry admission from
	// scratch after it releases them, without reserving the recovered space.
	pruneArgs := []string{"--apply", "--json"}
	if recovery.global {
		pruneArgs = append(pruneArgs, "--all")
	}

	if _, pruneErr := p.pruneTarget(pruneArgs, nil, &recovery); pruneErr != nil {
		return 1, fmt.Errorf("pruning for allocation: %w", pruneErr)
	}

	return p.tryCreate(command, args, nil)
}

func (p *policy) tryCreate(command string, args []string, recovery *allocationPrune) (status int, resultErr error) {
	args, machine := jsonFlag(args)
	caller := currentCaller()

	f := flags(command)
	branch := f.String("branch", "", "new branch name")
	agent := f.String("agent", caller.agent, "agent slug used in the checkout name")
	ownerID := f.String("owner-id", "", "full allocation or session owner identity")
	verbose := f.Bool("verbose", false, "return the full task record")
	base := f.String("base", "HEAD", "local base revision")
	destination := f.String("path", "", "new checkout directory")

	repo := f.String("repo", ".", "existing repository")
	if err := f.Parse(args); err != nil {
		return 2, err
	}

	if command == "start" && f.NArg() > 0 {
		if f.NArg() != 1 || *branch != "" || f.Arg(0) == "" {
			return 2, errors.New("usage: stagehand start [branch]")
		}

		*branch = f.Arg(0)
	} else if f.NArg() != 0 {
		return 2, errors.New("create accepts no positional arguments")
	}

	machine = machine || caller.detected
	compact := (caller.detected || command == "start") && !*verbose
	ownerProvided := false

	f.Visit(func(option *flag.Flag) {
		if option.Name == "owner-id" {
			ownerProvided = true
		}
	})

	if !ownerProvided {
		*ownerID = caller.owners[*agent]
	}

	if *agent == "" && caller.agent == "" {
		return 2, errors.New("multiple agent environments detected; select --agent or WORKTREE_AGENT")
	}

	if !agentPattern.MatchString(*agent) {
		return 2, errors.New("agent must be 1-48 lowercase letters, digits or hyphens, starting with a letter or digit")
	}

	common, err := p.commonAt(*repo)
	if err != nil {
		return 1, err
	}

	unlock, err := operationLock(common)
	if err != nil {
		return 1, err
	}

	defer func() { resultErr = errors.Join(resultErr, unlock()) }()

	if _, err = p.workingGit(*repo, "rev-parse", "--verify", "--end-of-options", *base+"^{commit}"); err != nil {
		return 1, err
	}

	state, err := p.reconcileAdmission(common, true)
	if err != nil {
		return 1, err
	}

	options := allocationOptions{repo: *repo, common: common, agent: *agent, branch: *branch, path: *destination}

	if *destination == "" {
		if len(state.Worktrees) == 0 {
			return 1, errors.New("repository has no primary checkout")
		}

		primary, ok := state.Worktrees[0]["worktree"].(gitText)
		if !ok || state.Worktrees[0]["bare"] == true {
			return 1, errors.New("bare repositories require an explicit --path")
		}

		options.primary = string(primary)
	}

	allocation, err := p.allocate(options, randomTaskID)
	if err != nil {
		if errors.Is(err, errAllocationRejected) {
			return 2, err
		}

		return 1, err
	}

	full, err := p.fullBudgets(common, state)
	if err != nil {
		return 1, err
	}

	if len(full) > 0 {
		if recovery == nil || !recovery.plan(full) {
			_, reportErr := reportBudgets(full, true)
			return 1, errors.Join(errBudgetFull, reportErr)
		}

		recovery.common = common

		recovery.source, err = canonical(*repo)
		if err != nil {
			return 1, err
		}

		recovery.destination = allocation.path
		recovery.cwd, err = canonical(".")

		return 1, err
	}

	id, path := allocation.id, allocation.path

	t := task{ID: id, Agent: *agent, OwnerID: *ownerID, Common: gitText(common), Path: gitText(path), Branch: gitText(allocation.branch), State: taskCreating, CreatedAt: time.Now().UTC()}
	if err = saveTask(t); err != nil {
		return 1, err
	}

	_, gitErr := p.workingGit(*repo, "worktree", "add", "--lock", "--reason", "worktree-manager:"+id, "-b", allocation.branch, "--", path, *base)
	actual, reconcileErr := p.reconcile(common)
	found := false

	if reconcileErr == nil {
		for _, row := range actual.Worktrees {
			candidate, valid := row["worktree"].(gitText)
			if !valid {
				continue
			}

			dir, dirErr := p.gitDirAt(string(candidate))
			if dirErr != nil {
				continue
			}
			//nolint:gosec // rationale: The native lock token identifies this task even if a checkout hook moved it.
			reason, readErr := os.ReadFile(filepath.Join(dir, "locked"))
			if readErr == nil && strings.TrimSpace(string(reason)) == "worktree-manager:"+id {
				found = true
				t.Path = candidate
				t.GitDir = gitText(dir)

				break
			}

			if string(candidate) == path {
				t.GitDir = gitText(dir)
			}
		}
	}

	if found {
		t.State = taskActive
		if markerErr := pinRegistration(string(t.GitDir), t.ID); markerErr != nil {
			t.State = taskUncertain
			reconcileErr = errors.Join(reconcileErr, markerErr)
		}
	} else {
		t.State = taskUncertain
		reconcileErr = errors.Join(reconcileErr, errors.New("could not confirm a surviving task checkout with its protection token; inspect repository state before retrying"))
	}

	combined := errors.Join(gitErr, reconcileErr)
	if combined != nil {
		t.Error = combined.Error()
		status = 1
	}

	if err = saveTask(t); err != nil {
		return 1, errors.Join(combined, err)
	}

	if err = p.taskResult(command, t, machine, compact); err != nil {
		return 1, errors.Join(combined, err)
	}

	return status, combined
}

func (p *policy) finish(args []string) (int, error) {
	args, machine, compact := finishOutputFlags(args)
	if len(args) > 1 || (len(args) == 1 && (args[0] == "" || strings.HasPrefix(args[0], "-"))) {
		return 2, errors.New("usage: stagehand finish [path]")
	}

	target := "."
	if len(args) == 1 {
		target = args[0]
	}

	path, err := canonical(target)
	if err != nil {
		return 1, err
	}

	if len(args) == 0 {
		top, topErr := p.workingGit(target, "rev-parse", "--show-toplevel")
		if topErr != nil {
			return 1, topErr
		}

		path, err = canonical(strings.TrimSuffix(string(top), "\n"))
		if err != nil {
			return 1, err
		}
	}

	t, err := p.prepareFinish(path)
	if err != nil {
		return 1, err
	}

	if t.State == taskRemoved {
		return 0, p.taskResult("finish", t, machine, compact)
	}
	// Leave the checkout before inspecting activity and running Git after removal.
	cwd, err := p.workingGit(".", "rev-parse", "--show-toplevel")
	if err == nil && strings.TrimSuffix(string(cwd), "\n") == path {
		p.finishParent = os.Getppid()

		if err = os.Chdir(string(t.Common)); err != nil {
			return 1, err
		}
	}

	status, err := p.pruneTarget([]string{"--worktree", path, "-b", "HEAD", "--accept-recent", "--accept-unmerged", "--apply", "--json"}, &t, nil)
	if err != nil || status != 0 {
		return status, err
	}

	return 0, p.taskResult("finish", t, machine, compact)
}

// Recover interrupted allocation under the same lock used by creation and cleanup.
func (p *policy) prepareFinish(path string) (selected task, resultErr error) {
	path = filepath.Clean(path)

	tasks, err := loadTasks()
	if err != nil {
		return selected, err
	}

	var pathMatches []task

	for _, t := range tasks {
		if t.State == taskRemoved || t.State == taskFailed {
			continue
		}

		_, matches, identityErr := p.observeTaskIdentity(gitText(path), t.ID)
		if identityErr != nil && !errors.Is(identityErr, os.ErrNotExist) {
			return selected, identityErr
		}

		if matches {
			selected = t
			break
		}

		if t.Path == gitText(path) {
			pathMatches = append(pathMatches, t)
		}
	}

	if selected.ID == "" {
		if len(pathMatches) != 1 {
			return selected, errors.New("checkout path does not identify one managed task")
		}

		selected = pathMatches[0]
	}

	unlock, err := operationLock(string(selected.Common))
	if err != nil {
		return selected, err
	}

	defer func() { resultErr = errors.Join(resultErr, unlock()) }()

	tasks, err = loadTasks()
	if err != nil {
		return selected, err
	}

	found := false

	for _, t := range tasks {
		if t.ID == selected.ID {
			selected = t
			found = true

			break
		}
	}

	if !found {
		return selected, errors.New("task disappeared during finish")
	}

	caller := currentCaller()
	if (caller.detected && caller.agent != selected.Agent) || (selected.OwnerID != "" && caller.owners[selected.Agent] != selected.OwnerID) {
		return selected, errors.New("checkout belongs to another owner")
	}
	// Absence alone cannot distinguish a removed allocation from a moved checkout.
	if _, statErr := os.Lstat(path); errors.Is(statErr, os.ErrNotExist) {
		if selected.Path != gitText(path) {
			return selected, errors.New("checkout path changed")
		}

		state, inventoryErr := p.inventory(string(selected.Common))
		if inventoryErr != nil {
			return selected, inventoryErr
		}

		for _, row := range state.Worktrees {
			candidate, ok := row["worktree"].(gitText)
			if !ok {
				return selected, errors.New("invalid worktree inventory")
			}

			if candidate == selected.Path || row["branch"] == gitText("refs/heads/"+string(selected.Branch)) {
				return selected, errors.New("task still has a registered checkout")
			}
			// The primary checkout has no linked-worktree registration marker.
			if row["bare"] == true || candidate == state.Worktrees[0]["worktree"] {
				continue
			}

			dir, matches, identityErr := p.observeTaskIdentity(candidate, selected.ID)
			if identityErr != nil {
				return selected, identityErr
			}

			if matches || (selected.GitDir != "" && gitText(dir) == selected.GitDir) {
				return selected, errors.New("task checkout moved; finish its current path")
			}
		}

		selected.Error = ""

		return selected, finishRemovedTask(&selected)
	} else if statErr != nil {
		return selected, statErr
	}

	dir, matches, err := p.observeTaskIdentity(gitText(path), selected.ID)
	if err != nil {
		return selected, err
	}

	common, commonErr := p.commonAt(path)
	if !matches || commonErr != nil || common != string(selected.Common) || (selected.GitDir != "" && dir != string(selected.GitDir)) {
		return selected, errors.New("managed checkout registration changed")
	}

	if selected.State == taskRemoved || selected.State == taskFailed {
		return selected, errors.New("task is no longer active")
	}

	if err = pinRegistration(dir, selected.ID); err != nil {
		return selected, err
	}

	selected.Path = gitText(path)
	selected.GitDir = gitText(dir)
	selected.State = taskActive
	selected.Error = ""

	return selected, saveTask(selected)
}

type taskRegistration struct {
	dir, owner string
}

func (p *policy) inspectTaskRegistration(path gitText) (taskRegistration, error) {
	// Without its own Git entry, a directory can resolve to an enclosing checkout.
	if _, err := os.Lstat(filepath.Join(filepath.Clean(string(path)), ".git")); err != nil {
		return taskRegistration{}, err
	}

	dir, err := p.gitDirAt(string(path))
	if err != nil {
		return taskRegistration{}, err
	}

	registration := taskRegistration{dir: dir}

	owner, err := registrationOwner(dir)
	if errors.Is(err, os.ErrNotExist) {
		//nolint:gosec // rationale: The native lock is secondary identity evidence.
		reason, lockErr := os.ReadFile(filepath.Join(dir, "locked"))
		if errors.Is(lockErr, os.ErrNotExist) {
			return registration, nil
		}

		if lockErr != nil {
			return registration, lockErr
		}

		if token, ok := strings.CutPrefix(strings.TrimSpace(string(reason)), "worktree-manager:"); ok {
			registration.owner = token
		}

		return registration, nil
	}

	registration.owner = owner

	return registration, err
}

func (p *policy) observeTaskIdentity(path gitText, id string) (string, bool, error) {
	registration, err := p.inspectTaskRegistration(path)
	if err != nil || registration.owner != id {
		return registration.dir, false, err
	}

	backlinkErr := verifyRegistrationBacklink(registration.dir, string(path))

	return registration.dir, backlinkErr == nil, backlinkErr
}

func verifyRegistrationBacklink(dir, checkout string) error {
	//nolint:gosec // rationale: Read the Git-owned backlink of the candidate native registration.
	data, err := os.ReadFile(filepath.Join(dir, "gitdir"))
	if err != nil {
		return err
	}

	gitFile := strings.TrimSuffix(string(data), "\n")
	if !filepath.IsAbs(gitFile) {
		gitFile = filepath.Join(dir, gitFile)
	}

	registeredCheckout, err := canonical(filepath.Dir(gitFile))
	if err != nil {
		return err
	}

	checkout, err = canonical(checkout)
	if err != nil {
		return err
	}

	if filepath.Base(gitFile) != ".git" || registeredCheckout != checkout {
		return errors.New("registration backlink points to a different checkout")
	}

	return nil
}

func finishRemovedTask(removed *task) error {
	now := time.Now().UTC()
	removed.State = taskRemoved
	removed.FinishedAt = &now
	removed.ArchiveRetired = false

	return saveTask(*removed)
}

func (p *policy) taskReports(tasks []task) ([]map[string]any, error) {
	rows := []map[string]any{}

	type inventoryObservation struct {
		state inventory
		err   error
	}

	type registrationObservation struct {
		registration taskRegistration
		err          error
	}

	inventories := map[gitText]inventoryObservation{}
	registrations := map[gitText]registrationObservation{}

	for _, t := range tasks {
		data, err := json.Marshal(t)
		if err != nil {
			return nil, err
		}

		decoded, err := decodeWire(data)
		if err != nil {
			return nil, err
		}

		row, valid := decoded.(map[string]any)
		if !valid {
			return nil, errors.New("invalid task report")
		}

		row["observed_path"] = nil
		row["observed_branch"] = nil
		row["observation"] = "unknown"

		observation, found := inventories[t.Common]
		if !found {
			observation.state, observation.err = p.inventory(string(t.Common))
			inventories[t.Common] = observation
		}

		state, inventoryErr := observation.state, observation.err
		if inventoryErr != nil {
			row["observation_error"] = inventoryErr.Error()
			rows = append(rows, row)

			continue
		}

		if t.State == taskCreating {
			row["observation_error"] = "worktree creation has not settled"
		} else {
			row["observation"] = "missing"
		}

		for _, checkout := range state.Worktrees {
			path, validPath := checkout["worktree"].(gitText)
			if !validPath {
				continue
			}

			identity, found := registrations[path]
			if !found {
				identity.registration, identity.err = p.inspectTaskRegistration(path)
				registrations[path] = identity
			}

			dir, identityErr := identity.registration.dir, identity.err

			matches := identityErr == nil && identity.registration.owner == t.ID
			if matches {
				identityErr = verifyRegistrationBacklink(dir, string(path))
				matches = identityErr == nil
			}

			if !matches {
				managerLock := checkout["locked"] == gitText("worktree-manager:"+t.ID)
				recordedCheckout := t.State != taskFinished && t.State != taskRemoved && t.State != taskFailed &&
					(path == t.Path || (dir != "" && dir == string(t.GitDir)) || checkout["branch"] == gitText("refs/heads/"+string(t.Branch)))

				if managerLock || recordedCheckout {
					row["observation"] = "identity_unverified"
					row["observation_error"] = "Git lists a possible checkout but its task identity could not be verified"

					if identityErr != nil {
						row["observation_error"] = identityErr.Error()
					}
				}

				continue
			}

			delete(row, "observation_error")
			row["observed_path"] = path

			if branch, named := checkout["branch"].(gitText); named {
				row["observed_branch"] = gitText(strings.TrimPrefix(string(branch), "refs/heads/"))
			}

			row["observation"] = "available"

			break
		}

		rows = append(rows, row)
	}

	return rows, nil
}
