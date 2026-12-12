package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

func (p *policy) staleRegistration(args []string) (int, error) {
	if len(args) != 4 || (args[0] != "check" && args[0] != "remove") {
		return 2, errors.New("expected stale registration operation, repository, path and HEAD")
	}

	repo, path, head := args[1], args[2], args[3]

	retain, err := p.staleRegistrationRetention(repo, path, head)
	if err != nil {
		return 2, err
	}

	if retain != "" {
		_, err := fmt.Fprintln(os.Stdout, retain)

		return 1, err
	}

	if args[0] == "remove" {
		// This invocation runs under the parent prune's repository operation lock.
		if _, err := p.workingGit(repo, "worktree", "remove", "--", path); err != nil {
			return 2, err
		}
	}

	return 0, nil
}

func (p *policy) staleRegistrationRetention(repo, path, head string) (string, error) {
	if !filepath.IsAbs(path) || head == "" {
		return "registration identity unavailable", nil
	}

	parent := filepath.Dir(path)

	//nolint:gosec // rationale: Read the parent of a Git-listed checkout selected by the prune plan.
	info, err := os.Stat(parent)
	if errors.Is(err, os.ErrNotExist) {
		return "checkout parent missing or not a directory", nil
	}

	if err != nil {
		return "", err
	}

	if !info.IsDir() {
		return "checkout parent missing or not a directory", nil
	}

	resolved, err := filepath.EvalSymlinks(parent)
	if err != nil {
		return "", err
	}

	if resolved != parent {
		return "checkout parent identity changed", nil
	}

	common, err := p.commonAt(repo)
	if err != nil {
		return "", err
	}

	state, err := p.inventory(common)
	if err != nil {
		return "", err
	}

	entry := linkedRegistration(state, path)
	if entry == nil || entry["HEAD"] != gitText(head) {
		return "registration identity changed", nil
	}

	if entry["locked"] != nil {
		return "locked", nil
	}

	if entry["prunable"] == nil {
		return "Git does not mark the registration prunable", nil
	}

	if within(path, filepath.Join(repo, ".worktrees", ".treehouse")) {
		return "reserved Treehouse pool", nil
	}

	protected, err := p.staleRegistrationProtected(common, path)
	if err != nil {
		return "", err
	}

	if protected {
		return "active task", nil
	}

	// A missing detached checkout can hold the last reference to a commit.
	refs, err := p.workingGit(repo, "for-each-ref", "--format=%(refname)", "--contains="+head, "refs/heads", "refs/remotes", "refs/tags")
	if err != nil {
		return "", err
	}

	if len(refs) == 0 {
		return "HEAD has no surviving branch or tag", nil
	}

	// Recheck after the metadata and retention lookups, just before removal.
	//nolint:gosec // rationale: Stat only the exact path from the revalidated Git registration.
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return "", err
		}

		return "checkout path returned", nil
	}

	return "", nil
}

func linkedRegistration(state inventory, path string) map[string]any {
	for i, entry := range state.Worktrees {
		if i != 0 && entry["worktree"] == gitText(path) {
			return entry
		}
	}

	return nil
}

func (p *policy) staleRegistrationProtected(common, path string) (bool, error) {
	tasks, err := loadTasks()
	if err != nil {
		return false, err
	}

	for _, t := range tasks {
		protected, err := t.protected()
		if err != nil {
			return false, err
		}

		if !protected && !t.ArchiveRetired {
			continue
		}

		switch {
		case within(string(t.Path), path):
			return true, nil
		case string(t.Common) != common:
			continue
		case t.GitDir == "":
			return true, nil
		case verifyRegistrationBacklink(string(t.GitDir), path) == nil:
			return true, nil
		}
	}

	return false, nil
}
