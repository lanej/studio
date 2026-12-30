package main

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	git "github.com/go-git/go-git/v6"
	"github.com/go-git/go-git/v6/plumbing"
	formatconfig "github.com/go-git/go-git/v6/plumbing/format/config"
)

// Only the preview uses these observations. The locked apply pass inventories
// again and performs its own checks immediately before removing a checkout.
type repositoryScan struct {
	primary, base, baseID, listing string
}

func (p *policy) scanRegistered(requestedBase string, live bool) error {
	paths, err := nulFields(os.Getenv("WORKTREE_MANAGER_REGISTERED"))
	if err != nil {
		return err
	}

	return p.scanPaths(paths, requestedBase, "", true, live)
}

func (p *policy) scanPaths(paths []string, requestedBase, target string, registered, live bool) error {
	// Initialize the Git environment once before sharing it with workers.
	if _, err := p.repositoryEnvironment(); err != nil {
		return err
	}

	// Live events share the existing four-field NUL framing. Only the terminal
	// reader requests events; primary paths are absolute and never event names.
	var stream sync.Mutex

	var writeErr error

	writeRecord := func(primary, base, baseID, listing string) error {
		stream.Lock()
		defer stream.Unlock()

		if writeErr == nil {
			_, writeErr = fmt.Fprintf(os.Stdout, "%s\x00%s\x00%s\x00%s\x00", primary, base, baseID, listing)
		}

		return writeErr
	}

	concurrency := min(8, runtime.GOMAXPROCS(0))

	var prepared []inventory

	var inspected func(gitText, map[string]any)

	if live {
		// Reuse the discovery inventories for metadata rather than inventorying
		// every repository twice. Finish discovery before querying task owners.
		prepared = p.prepareLiveScan(paths, target, concurrency, registered, writeRecord)
		if err := writeRecord("preflight", "", "", ""); err != nil {
			return err
		}

		inspected = func(repository gitText, row map[string]any) {
			if path, ok := row["worktree"].(gitText); ok {
				// A progress event is not a removal decision.
				commitTime, valid := row["commitTime"].(gitText)
				if !valid {
					commitTime = ""
				}

				if err := writeRecord("metadata", string(path), string(commitTime), string(repository)); err != nil {
					return // writeRecord retains the error for the ordered result stream.
				}
			}
		}
	}

	var taskCheck func(string) (string, error)
	if os.Getenv("WORKTREE_MANAGER_FORCE") != "1" {
		taskCheck = p.previewTaskCheck()
	}

	results := make([]chan repositoryScan, len(paths))
	jobs := make(chan int, len(paths))

	for i := range paths {
		results[i] = make(chan repositoryScan, 1)
		jobs <- i
	}

	close(jobs)

	// Bound open pack files and concurrent Git processes even on large hosts.
	var workers sync.WaitGroup

	repositoryWorkers := min(concurrency, len(paths))
	for range repositoryWorkers {
		workers.Go(func() {
			for i := range jobs {
				if p.ctx.Err() != nil {
					return
				}

				var state *inventory

				if live {
					state = &prepared[i]
				}

				results[i] <- p.scanRepository(paths[i], requestedBase, target, taskCheck, registered, concurrency/repositoryWorkers, state, inspected)
			}
		})
	}

	defer workers.Wait()

	// Keep registry order and stable sort ties, regardless of completion order.
	for _, done := range results {
		select {
		case <-p.ctx.Done():
			return p.ctx.Err()
		case r := <-done:
			if err := writeRecord(r.primary, r.base, r.baseID, r.listing); err != nil {
				return err
			}
		}
	}

	return nil
}

func (p *policy) prepareLiveScan(paths []string, target string, concurrency int, registered bool, emit func(string, string, string, string) error) []inventory {
	states := make([]inventory, len(paths))
	jobs := make(chan int, len(paths))

	for i := range paths {
		jobs <- i
	}

	close(jobs)

	var group sync.WaitGroup

	for range min(concurrency, len(paths)) {
		group.Go(func() {
			for i := range jobs {
				if p.ctx.Err() != nil {
					return
				}

				state := p.scanInventory(paths[i], registered)
				states[i] = state

				if len(state.Worktrees) == 0 {
					continue
				}

				primary, valid := state.Worktrees[0]["worktree"].(gitText)
				if !valid {
					continue
				}

				for _, row := range state.Worktrees[1:] {
					if path, ok := row["worktree"].(gitText); ok && (target == "" || string(path) == target) {
						if err := emit("pending", string(path), "", string(primary)); err != nil {
							return
						}
					}
				}
			}
		})
	}

	group.Wait()

	return states
}

// Resolve each managed task location at most once per preview, including
// when checking for protected descendants in unrelated repositories.
func (p *policy) previewTaskCheck() func(string) (string, error) {
	tasks, err := loadTasks()
	if err != nil {
		return nil
	}

	protected := make([]task, 0, len(tasks))
	owners := []string{}

	for _, t := range tasks {
		active, stateErr := t.protected()
		if stateErr != nil {
			return nil
		}

		if !active && !t.ArchiveRetired {
			continue
		}

		protected = append(protected, t)
		if t.Agent == "codex" && t.OwnerID != "" {
			owners = append(owners, t.OwnerID)
		}
	}

	tasks = protected

	// Runtime evidence changes presentation only; an idle or missing thread
	// is not authorization to release a durable registration.
	sessions := map[string]archivedSession{}

	var runtimeOwners map[string]codexOwnerObservation

	metadataAvailable := false

	// Task registration resolution and Codex owner evidence do not depend on
	// each other. Keep the conservative fallback if either snapshot fails.
	var reports []map[string]any

	var reportErr error

	var observations sync.WaitGroup

	observations.Go(func() {
		reports, reportErr = p.previewTaskReports(tasks)
	})

	if len(owners) > 0 {
		if rows, listErr := p.archiveSessions.List(p.ctx); listErr == nil {
			metadataAvailable = true

			for _, session := range rows {
				sessions[session.ID] = session
			}
		}

		var observeErr error

		runtimeOwners, observeErr = p.observeCodexOwners(owners)
		if observeErr != nil {
			runtimeOwners = nil
		}
	}

	now := time.Now()

	staleHours, parseErr := strconv.ParseInt(os.Getenv("WORKTREE_MANAGER_TASK_STALE_HOURS"), 10, 64)
	if parseErr != nil || staleHours < 0 || staleHours > 999999 {
		staleHours = 24
	}

	// Resolve the task registrations in one snapshot, including moved checkouts.
	observations.Wait()

	if reportErr != nil {
		return nil
	}

	locations := make(map[string]func() (string, error), len(tasks))
	for i, t := range tasks {
		candidate := t.Path
		if observed, valid := reports[i]["observed_path"].(gitText); valid {
			candidate = observed
		}

		locations[t.ID] = sync.OnceValues(func() (string, error) {
			return canonical(string(candidate))
		})
	}

	return func(path string) (string, error) {
		var matched task

		active, err := p.activeAmong(tasks, path, "", func(t task) (string, error) {
			return locations[t.ID]()
		}, &matched)
		if err != nil || !active {
			return "", err
		}

		return describeTaskProtection(matched, sessions, runtimeOwners, metadataAvailable, now, staleHours), nil
	}
}

// Group by common directory so taskReports still observes each repository
// and each registration once. The result indexes retain the original task order.
func (p *policy) previewTaskReports(tasks []task) ([]map[string]any, error) {
	groups := [][]int{}
	byCommon := map[gitText]int{}

	for i, t := range tasks {
		group, found := byCommon[t.Common]
		if !found {
			group = len(groups)
			byCommon[t.Common] = group

			groups = append(groups, nil)
		}

		groups[group] = append(groups[group], i)
	}

	rows := make([]map[string]any, len(tasks))
	errs := make([]error, len(groups))
	jobs := make(chan int, len(groups))

	for i := range groups {
		jobs <- i
	}

	close(jobs)

	var workers sync.WaitGroup

	for range min(8, runtime.GOMAXPROCS(0), len(groups)) {
		workers.Go(func() {
			for group := range jobs {
				if p.ctx.Err() != nil {
					errs[group] = p.ctx.Err()

					continue
				}

				grouped := make([]task, 0, len(groups[group]))
				for _, i := range groups[group] {
					grouped = append(grouped, tasks[i])
				}

				report, err := p.taskReports(grouped)
				if err != nil {
					errs[group] = err

					continue
				}

				for j, i := range groups[group] {
					rows[i] = report[j]
				}
			}
		})
	}

	workers.Wait()

	for _, err := range errs {
		if err != nil {
			return nil, err
		}
	}

	return rows, nil
}

func (p *policy) scanInventory(common string, registered bool) inventory {
	resolved, err := filepath.EvalSymlinks(common)
	if err != nil || !filepath.IsAbs(common) || resolved != common {
		return inventory{}
	}

	var state inventory
	if registered {
		state, err = p.reconcile(common)
	} else {
		state, err = p.inventory(common)
	}

	if err != nil || len(state.Worktrees) == 0 || state.Worktrees[0]["bare"] == true {
		return inventory{}
	}

	primary, ok := state.Worktrees[0]["worktree"].(gitText)
	if !ok || filepath.Join(string(primary), ".git") != common || verifyInventoryOwnership(string(primary)) != nil ||
		!missingPath(filepath.Join(common, "commondir")) {
		return inventory{}
	}

	return state
}

func (p *policy) scanRepository(common, requestedBase, target string, taskCheck func(string) (string, error), registered bool, workers int, prepared *inventory, inspected func(gitText, map[string]any)) repositoryScan {
	var state inventory

	if prepared != nil {
		state = *prepared
	} else {
		state = p.scanInventory(common, registered)
	}

	if len(state.Worktrees) == 0 {
		return repositoryScan{}
	}

	primary, ok := state.Worktrees[0]["worktree"].(gitText)
	if !ok {
		return repositoryScan{}
	}

	result := repositoryScan{primary: string(primary)}

	repo, openErr := openInventoryRepository(common, common)
	if openErr == nil {
		if requestedBase == "" {
			result.base, result.baseID = defaultScanBase(repo)
		}

		if closeErr := repo.Close(); closeErr != nil {
			return repositoryScan{}
		}
	}

	// Worktrees share a repository, but their read-only native checks are independent.
	// Registered scans already parallelize repositories; avoid multiplying workers.
	jobs := make(chan map[string]any, state.LinkedCount)
	for _, row := range state.Worktrees[1:] {
		if target == "" || row["worktree"] == gitText(target) {
			jobs <- row
		}
	}

	close(jobs)

	var group sync.WaitGroup
	for range min(workers, state.LinkedCount) {
		group.Go(func() {
			// Use a worker-owned repository handle; go-git storage and pack
			// caches are not shared between simultaneous commit lookups.
			commitRepo, err := openInventoryRepository(common, common)

			var commitRows []map[string]any

			if err == nil {
				defer func() {
					if closeErr := commitRepo.Close(); closeErr != nil {
						// Native Git supplies the commit age if the observation failed.
						for _, row := range commitRows {
							delete(row, "commitTime")
						}
					}
				}()
			}

			for row := range jobs {
				if p.ctx.Err() != nil {
					return
				}

				if err == nil {
					scanCheckoutCommit(commitRepo, row)

					commitRows = append(commitRows, row)
				}

				if os.Getenv("WORKTREE_MANAGER_FORCE") == "1" {
					path, pathOK := row["worktree"].(gitText)

					head, headOK := row["HEAD"].(gitText)
					if pathOK && headOK && row["prunable"] == nil &&
						p.forceRegistrationIdentity(string(primary), string(path), string(head)) == nil {
						row["verified"] = true
					}
				} else {
					p.scanCheckout(row, taskCheck)
				}

				if inspected != nil {
					inspected(primary, row)
				}
			}
		})
	}

	group.Wait()

	if state.LinkedCount == 0 {
		return result
	}

	// TMPDIR is the private staging directory owned by runCleanup.
	file, err := os.CreateTemp("", "scan-")
	if err != nil {
		return repositoryScan{}
	}

	writeErr := writeCleanupInventory(bufio.NewWriter(file), state)
	if closeErr := file.Close(); writeErr != nil || closeErr != nil {
		return repositoryScan{}
	}

	result.listing = file.Name()

	return result
}

// Handle conventional, unambiguous refs in process. Let Git resolve unusual
// symbolic refs, tags, invalid objects and explicit -b overrides as before.
func defaultScanBase(repo *git.Repository) (string, string) {
	const remote = "refs/remotes/origin/HEAD"

	ref, err := repo.Reference(remote, false)

	var name plumbing.ReferenceName

	switch {
	case err == nil && ref.Type() == plumbing.SymbolicReference && strings.HasPrefix(string(ref.Target()), "refs/remotes/origin/"):
		name = ref.Target()
	case errors.Is(err, plumbing.ErrReferenceNotFound):
		name = "refs/heads/main"
		if _, mainErr := repo.Reference(name, false); errors.Is(mainErr, plumbing.ErrReferenceNotFound) {
			name = "refs/heads/master"
		}
	default:
		return "", ""
	}

	if name.Validate() != nil {
		return "", ""
	}

	short := name.Short()
	for _, prefix := range []string{"refs/", "refs/tags/", "refs/heads/"} {
		other := plumbing.ReferenceName(prefix + short)
		if other != name {
			if _, otherErr := repo.Reference(other, false); !errors.Is(otherErr, plumbing.ErrReferenceNotFound) {
				return "", ""
			}
		}
	}

	base, err := repo.Reference(name, false)
	if err != nil || base.Type() != plumbing.HashReference {
		return "", ""
	}

	if _, ok := originalCommitTime(repo, base.Hash()); !ok {
		return "", ""
	}

	return short, base.Hash().String()
}

// Git honors replacement objects, including packed refs. Leave both base
// verification and commit age to Git when the raw commit may differ.
func originalCommitTime(repo *git.Repository, id plumbing.ObjectID) (int64, bool) {
	replacement := plumbing.ReferenceName("refs/replace/" + id.String())
	if _, err := repo.Reference(replacement, false); !errors.Is(err, plumbing.ErrReferenceNotFound) {
		return 0, false
	}

	commit, err := repo.CommitObject(id)
	if err != nil || commit.Committer.When.IsZero() {
		return 0, false
	}

	ts := commit.Committer.When.Unix()

	return ts, ts >= 0
}

func scanCheckoutCommit(repo *git.Repository, row map[string]any) {
	head, headOK := row["HEAD"].(gitText)
	if !headOK || row["prunable"] != nil {
		return
	}

	if id, ok := plumbing.FromHex(string(head)); ok {
		if ts, original := originalCommitTime(repo, id); original {
			row["commitTime"] = gitText(strconv.FormatInt(ts, 10))
		}
	}
}

func (p *policy) scanCheckout(row map[string]any, taskCheck func(string) (string, error)) {
	path, pathOK := row["worktree"].(gitText)

	head, headOK := row["HEAD"].(gitText)
	if !pathOK || !headOK || row["prunable"] != nil {
		return
	}

	// Preserve the existing git hash-object cache key without forking Git.
	hasher := plumbing.NewHasher(formatconfig.SHA1, plumbing.BlobObject, int64(len(path)))
	if _, err := hasher.Write([]byte(path)); err == nil {
		row["sizeKey"] = gitText(hasher.Sum().String())
	}

	if taskCheck != nil {
		if reason, err := taskCheck(string(path)); err == nil {
			row["task"] = gitText("clear")
			if reason != "" {
				row["task"] = gitText(reason)

				return
			}
		}
	}

	if row["locked"] == nil && p.cleanCheckoutMetadata(string(path), string(head)) {
		row["verified"] = true
	}
}

// Batch native Git's layout and index probes. Any unexpected output, lock,
// hidden entry or conflict falls through to the detailed per-check diagnostics.
func (p *policy) cleanCheckoutMetadata(path, head string) bool {
	markers := []string{"locked", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START", "rebase-merge", "rebase-apply", "sequencer", "index.lock"}
	args := []string{"rev-parse", "--path-format=absolute", "--show-toplevel"}

	for _, marker := range markers {
		args = append(args, "--git-path", marker)
	}

	data, err := p.workingGit(path, append(args, "HEAD")...)
	if err != nil {
		return false
	}

	lines := strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
	if len(lines) != len(markers)+2 || lines[0] != path || lines[len(lines)-1] != head {
		return false
	}

	for i, marker := range markers {
		name := lines[i+1]
		if !filepath.IsAbs(name) || filepath.Base(name) != marker || !missingPath(name) {
			return false
		}
	}

	index, err := p.workingGit(path, "ls-files", "-v", "--stage", "-z")
	if err != nil {
		return false
	}

	for len(index) > 0 {
		entry, rest, complete := bytes.Cut(index, []byte{0})

		meta, _, tab := bytes.Cut(entry, []byte{'\t'})
		if !complete || !tab || !bytes.HasPrefix(meta, []byte("H ")) || !bytes.HasSuffix(meta, []byte(" 0")) {
			return false
		}

		index = rest
	}

	return true
}
