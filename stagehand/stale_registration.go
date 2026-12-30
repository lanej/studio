package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func (p *policy) staleRegistration(args []string) (int, error) {
	if len(args) != 4 || (args[0] != "check" && args[0] != "remove") {
		return 2, errors.New("expected stale registration operation, repository, path and HEAD")
	}

	repo, path, head := args[1], args[2], args[3]

	force := os.Getenv("WORKTREE_MANAGER_FORCE") == "1"

	var retain string
	var err error

	if force {
		err = p.forceRegistrationIdentity(repo, path, head)
		if err == nil && !missingPath(path) {
			err = errors.New("checkout path returned")
		}
	} else {
		retain, err = p.staleRegistrationRetention(repo, path, head)
	}

	if err != nil {
		return 2, err
	}

	if retain != "" {
		_, err := fmt.Fprintln(os.Stdout, retain)

		return 1, err
	}

	if args[0] == "remove" {
		destination, err := p.archiveStaleRegistrationMode(repo, path, head, force)
		if err != nil {
			return 2, err
		}

		_, err = fmt.Fprintf(os.Stdout, "Archived Git registration at %q\n", destination)

		return 0, err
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

	registration, err := staleRegistrationDirectory(common, path)
	if err != nil {
		return "", err
	}

	retain, err := p.staleIndexRetention(registration, head)
	if err != nil || retain != "" {
		return retain, err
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

func staleRegistrationDirectory(common, path string) (string, error) {
	registrations := filepath.Join(common, "worktrees")

	entries, err := os.ReadDir(registrations)
	if err != nil {
		return "", err
	}

	var registration string

	for _, entry := range entries {
		dir := filepath.Join(registrations, entry.Name())
		if !entry.IsDir() || verifyRegistrationBacklink(dir, path) != nil {
			continue
		}

		if registration != "" {
			return "", errors.New("multiple Git registrations match the checkout")
		}

		registration = dir
	}

	if registration == "" {
		return "", errors.New("stale Git registration identity changed")
	}

	return registration, nil
}

func (p *policy) staleIndexRetention(registration, head string) (string, error) {
	for _, marker := range []string{"MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START", "rebase-merge", "rebase-apply", "sequencer", "index.lock"} {
		if !missingPath(filepath.Join(registration, marker)) {
			return "Git operation in progress or state unavailable", nil
		}
	}

	index, err := os.Lstat(filepath.Join(registration, "index"))
	if errors.Is(err, os.ErrNotExist) {
		return "Git index unavailable", nil
	}

	if err != nil {
		return "", err
	}

	if !index.Mode().IsRegular() {
		return "Git index unavailable", nil
	}

	// Moving the index outside worktrees would release its uniquely staged
	// objects from Git's garbage-collection roots.
	changes, err := p.command(registration, "diff-index", "--cached", "--name-only", "-z", head, "--")
	if err != nil {
		return "", err
	}

	if len(changes) != 0 {
		return "staged changes in missing checkout", nil
	}

	return "", nil
}

func (p *policy) archiveStaleRegistration(repo, path, head string) (string, error) {
	return p.archiveStaleRegistrationMode(repo, path, head, false)
}

// Archive the exact Git admin directory under the parent prune's operation
// lock. The checkout path can reappear independently of that lock.
//
//nolint:gosec // rationale: Operate on Git administrative paths under the canonical common directory.
func (p *policy) archiveStaleRegistrationMode(repo, path, head string, force bool) (_ string, resultErr error) {
	common, err := p.commonAt(repo)
	if err != nil {
		return "", err
	}

	registration, err := staleRegistrationDirectory(common, path)
	if err != nil {
		return "", err
	}

	original, err := os.Lstat(registration)
	if err != nil {
		return "", err
	}

	if !original.IsDir() {
		return "", errors.New("stale Git registration identity changed")
	}

	root := filepath.Join(common, "worktree-policy", "archived-worktree-registrations")
	if err = os.MkdirAll(root, 0o700); err != nil {
		return "", err
	}

	batch, err := os.MkdirTemp(root, "prune-")
	if err != nil {
		return "", err
	}

	defer func() {
		if resultErr != nil {
			// Only remove an empty staging directory. A populated archive is recoverable.
			entries, readErr := os.ReadDir(batch)
			if readErr == nil && len(entries) == 0 {
				resultErr = errors.Join(resultErr, os.Remove(batch))
			}
		}
	}()

	actual, err := p.git(registration, false, "rev-parse", "--verify", "HEAD")
	if err != nil {
		return "", err
	}

	if !force {
		retain, err := p.staleIndexRetention(registration, head)
		if err != nil {
			return "", err
		}

		if retain != "" {
			return "", fmt.Errorf("retain stale Git registration: %s", retain)
		}
	}

	current, err := os.Lstat(registration)
	if err != nil {
		return "", err
	}

	if actual != head || !os.SameFile(original, current) || verifyRegistrationBacklink(registration, path) != nil {
		return "", errors.New("stale Git registration identity changed")
	}

	if (!force && !missingPath(filepath.Join(registration, "locked"))) || !missingPath(path) {
		return "", errors.New("stale Git registration was locked or the checkout path returned")
	}

	destination := filepath.Join(batch, filepath.Base(registration))
	if err = os.Rename(registration, destination); err != nil {
		return "", err
	}

	if !missingPath(path) || (!force && !missingPath(filepath.Join(destination, "locked"))) {
		// Git's own commands do not share our operation lock. Restore only if
		// Git has not recreated the original registration in the meantime.
		if missingPath(registration) && os.Rename(destination, registration) == nil {
			return "", errors.New("checkout path or Git lock returned; restored its registration")
		}

		return "", fmt.Errorf("checkout path or Git lock returned; recover Git registration from %q", destination)
	}

	return destination, nil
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

// Force bypasses retention policy, not the identity of the selected Git
// registration. In particular, never remove a replacement directory, primary
// checkout, common Git directory, or a separately registered nested checkout.
func (p *policy) forceRegistrationIdentity(repo, path, head string) error {
	resolved, err := canonical(path)
	if err != nil {
		return err
	}

	if !filepath.IsAbs(path) || resolved != path || head == "" {
		return errors.New("checkout registration identity unavailable")
	}

	common, err := p.commonAt(repo)
	if err != nil {
		return err
	}

	if within(repo, path) || within(common, path) {
		return errors.New("checkout contains primary repository")
	}

	state, err := p.inventory(common)
	if err != nil {
		return err
	}

	entry := linkedRegistration(state, path)
	if entry == nil || entry["HEAD"] != gitText(head) {
		return errors.New("checkout registration identity changed")
	}

	for _, row := range state.Worktrees {
		if nested, ok := row["worktree"].(gitText); ok && string(nested) != path && within(string(nested), path) {
			return errors.New("checkout contains a separately registered worktree")
		}
	}

	registration, err := staleRegistrationDirectory(common, path)
	if err != nil {
		return err
	}

	// Missing directories are eligible for registration-only cleanup.
	if missingPath(path) {
		return nil
	}

	dir, err := p.gitDirAt(path)
	if err != nil {
		return err
	}

	if dir != registration {
		return errors.New("checkout points to a different Git registration")
	}

	top, err := p.workingGit(path, "rev-parse", "--show-toplevel")
	if err != nil {
		return err
	}

	if string(top) != path+"\n" {
		return errors.New("checkout root changed")
	}

	// Known nested tasks are separate checkouts, not files owned by this
	// target. Failure to read optional task metadata does not veto force.
	if tasks, loadErr := loadTasks(); loadErr == nil {
		for _, t := range tasks {
			// Read the native backlink directly, avoiding per-task inventory
			// and session inspection. It also catches moved worktrees.
			if t.GitDir == "" {
				continue
			}

			//nolint:gosec // rationale: Read only the native backlink recorded for a managed task.
			raw, readErr := os.ReadFile(filepath.Join(string(t.GitDir), "gitdir"))
			if readErr != nil {
				continue
			}

			gitFile := strings.TrimSuffix(string(raw), "\n")
			if !filepath.IsAbs(gitFile) {
				gitFile = filepath.Join(string(t.GitDir), gitFile)
			}

			nested, pathErr := canonical(filepath.Dir(gitFile))
			if pathErr == nil && nested != path && within(nested, path) && !missingPath(nested) {
				return errors.New("checkout contains a separately registered task")
			}
		}
	}

	return nil
}
