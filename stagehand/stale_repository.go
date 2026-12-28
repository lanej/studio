package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// Temporary repositories are registered by Git hooks even when their caller
// later deletes the fixture. Keep durable or merely inaccessible paths visible.
type staleRepository struct {
	common string
	record string
	info   os.FileInfo
	scope  func(string) bool
}

func temporaryRegistryPath(path string) bool {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return false
	}

	if within(path, "/tmp") || within(path, "/private/tmp") {
		return true
	}

	temp, err := filepath.EvalSymlinks(os.TempDir())

	return err == nil && within(temp, "/private/var/folders") && within(path, temp)
}

func missingPath(path string) bool {
	//nolint:gosec // rationale: Test existence of the exact Git path without following symlinks.
	_, err := os.Lstat(path)

	return errors.Is(err, os.ErrNotExist)
}

func inspectStaleRepository(common string) (staleRepository, bool) {
	record, err := registryPath(common)
	if err != nil {
		return staleRepository{}, false
	}

	return inspectStaleRepositoryRecord(record, temporaryRegistryPath)
}

func inspectStaleRepositoryRecord(record string, scope func(string) bool) (staleRepository, bool) {
	return inspectStaleRepositoryAt(record, record, scope)
}

func inspectStaleRepositoryAt(record, location string, scope func(string) bool) (staleRepository, bool) {
	info, err := os.Lstat(location)
	if err != nil || !info.Mode().IsRegular() {
		return staleRepository{}, false
	}
	//nolint:gosec // rationale: Read only the exact hashed registry record.
	data, err := os.ReadFile(location)
	if err != nil {
		return staleRepository{}, false
	}

	var stored struct {
		Common    gitText `json:"common_gitdir"`
		Inventory *struct {
			LinkedCount int `json:"linked_count"`
			Worktrees   []struct {
				Path gitText `json:"worktree"`
			} `json:"worktrees"`
		} `json:"inventory"`
	}

	if decodeErr := json.Unmarshal(data, &stored); decodeErr != nil ||
		stored.Inventory == nil || len(stored.Inventory.Worktrees) == 0 ||
		stored.Inventory.LinkedCount != len(stored.Inventory.Worktrees)-1 {
		return staleRepository{}, false
	}

	common := string(stored.Common)
	expected, err := registryPath(common)

	if err != nil || record != expected || !scope(common) || !missingPath(common) {
		return staleRepository{}, false
	}

	for _, entry := range stored.Inventory.Worktrees {
		path := string(entry.Path)
		if !scope(path) || !missingPath(path) {
			return staleRepository{}, false
		}
	}

	return staleRepository{common: common, record: record, info: info, scope: scope}, true
}

// Use the same lock for registry publication and archival. Lock files live
// outside the active registry and are kept so waiters always share an inode.
func registryRecordLock(record string) (func() error, error) {
	root := filepath.Join(filepath.Dir(filepath.Dir(record)), "registry-locks")
	if err := os.MkdirAll(root, 0o750); err != nil {
		return nil, err
	}

	//nolint:gosec // rationale: The lock name comes from the hashed registry record.
	file, err := os.OpenFile(filepath.Join(root, filepath.Base(record)+".lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}

	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
		return nil, errors.Join(err, file.Close())
	}

	return file.Close, nil
}

func archiveStaleRepository(plan staleRepository, destination string) (archived bool, resultErr error) {
	release, err := registryRecordLock(plan.record)
	if err != nil {
		return false, err
	}

	defer func() { resultErr = errors.Join(resultErr, release()) }()

	current, safe := inspectStaleRepositoryRecord(plan.record, plan.scope)
	if !safe || current.common != plan.common || !os.SameFile(plan.info, current.info) || !plan.info.ModTime().Equal(current.info.ModTime()) {
		return false, nil
	}

	if err = os.Rename(plan.record, destination); err != nil {
		return false, err
	}

	// Repository restores do not take the Stagehand registry lock.
	if _, safe := inspectStaleRepositoryAt(plan.record, destination, plan.scope); !safe {
		if !missingPath(plan.record) {
			return true, fmt.Errorf("registry was replaced while archiving; prior record saved at %q", destination)
		}

		if restoreErr := os.Rename(destination, plan.record); restoreErr != nil {
			return true, fmt.Errorf("registry could not be restored from %q: %w", destination, restoreErr)
		}

		return false, nil
	}

	return true, nil
}

// Archive exact files outside the active registry so capacity checks ignore
// them and the original records remain recoverable.
func processStaleRepositories(plans []staleRepository, apply bool) ([]map[string]any, error) {
	rows := make([]map[string]any, 0, len(plans))

	var batch string

	var failures error

	for _, plan := range plans {
		row := map[string]any{"common_gitdir": gitText(plan.common), "action": "archive-registration", "outcome": "eligible"}
		rows = append(rows, row)

		if !apply {
			continue
		}

		var err error

		if batch == "" {
			root := filepath.Join(filepath.Dir(filepath.Dir(plan.record)), "archived-registrations")
			if err = os.MkdirAll(root, 0o700); err == nil {
				batch, err = os.MkdirTemp(root, "prune-")
			}
		}

		row["outcome"] = "retained"

		if err == nil {
			destination := filepath.Join(batch, filepath.Base(plan.record))

			var archived bool

			archived, err = archiveStaleRepository(plan, destination)
			if archived {
				row["outcome"] = "archived"
				row["archive_path"] = gitText(destination)
			}
		}

		if err != nil {
			row["error"] = err.Error()
			failures = errors.Join(failures, fmt.Errorf("archive stale repository %s: %w", plan.common, err))
		}
	}

	return rows, failures
}

func showStaleRepositories(rows []map[string]any, missing int) error {
	if missing > 0 {
		if _, err := fmt.Fprintf(os.Stdout, "Missing repositories skipped: %d\n", missing); err != nil {
			return err
		}
	}

	for _, row := range rows {
		if _, err := fmt.Fprintf(os.Stdout, "Stale repository registration %s: %s\n", printable(row["outcome"]), printable(row["common_gitdir"])); err != nil {
			return err
		}
	}

	return nil
}
