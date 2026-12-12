package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// Temporary repositories are registered by Git hooks even when their caller
// later deletes the fixture. Keep durable or merely inaccessible paths visible.
type staleRepository struct {
	common string
	record string
	info   os.FileInfo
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
	_, err := os.Lstat(path)

	return errors.Is(err, os.ErrNotExist)
}

func inspectStaleRepository(common string) (staleRepository, bool) {
	if !temporaryRegistryPath(common) || !missingPath(common) {
		return staleRepository{}, false
	}

	record, err := registryPath(common)
	if err != nil {
		return staleRepository{}, false
	}

	info, err := os.Lstat(record)
	if err != nil || !info.Mode().IsRegular() {
		return staleRepository{}, false
	}
	//nolint:gosec // rationale: Read only the exact hashed registry record.
	data, err := os.ReadFile(record)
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

	if err := json.Unmarshal(data, &stored); err != nil || string(stored.Common) != common ||
		stored.Inventory == nil || len(stored.Inventory.Worktrees) == 0 ||
		stored.Inventory.LinkedCount != len(stored.Inventory.Worktrees)-1 {
		return staleRepository{}, false
	}

	for _, entry := range stored.Inventory.Worktrees {
		path := string(entry.Path)
		if !temporaryRegistryPath(path) || !missingPath(path) {
			return staleRepository{}, false
		}
	}

	return staleRepository{common: common, record: record, info: info}, true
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

		current, safe := inspectStaleRepository(plan.common)
		if !safe || !os.SameFile(plan.info, current.info) || !plan.info.ModTime().Equal(current.info.ModTime()) {
			row["outcome"] = "retained"

			continue
		}

		var err error

		if batch == "" {
			root := filepath.Join(filepath.Dir(filepath.Dir(plan.record)), "archived-registrations")
			if err = os.MkdirAll(root, 0o700); err == nil {
				batch, err = os.MkdirTemp(root, "prune-")
			}
		}

		if err == nil {
			destination := filepath.Join(batch, filepath.Base(plan.record))
			if err = os.Rename(plan.record, destination); err == nil {
				row["outcome"] = "archived"
				row["archive_path"] = gitText(destination)
			}
		}

		if err != nil {
			row["outcome"] = "retained"
			row["error"] = err.Error()
			failures = errors.Join(failures, fmt.Errorf("archive stale repository %s: %w", plan.common, err))
		}
	}

	return rows, failures
}

func showStaleRepositories(rows []map[string]any) error {
	for _, row := range rows {
		if _, err := fmt.Fprintf(os.Stdout, "Stale repository registration %s: %s\n", printable(row["outcome"]), printable(row["common_gitdir"])); err != nil {
			return err
		}
	}

	return nil
}
