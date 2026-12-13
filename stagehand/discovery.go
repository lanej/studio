package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"unicode"
)

func (p *policy) discover(roots []string) ([]string, map[string]bool, []string) {
	seen := map[string]bool{}
	repositories := []string{}
	scanned := map[string]bool{}
	problems := []string{}
	register := func(path string) bool {
		common, err := p.commonAt(path)
		if err != nil {
			return false
		}

		if !seen[common] {
			seen[common] = true
			repositories = append(repositories, common)
		}

		return true
	}
	excluded := map[string]bool{".git": true, "node_modules": true, ".venv": true, "target": true, ".worktrees": true, ".treehouse": true, "__pycache__": true}

	for _, root := range roots {
		resolved, err := canonical(root)
		if err != nil {
			problems = append(problems, fmt.Sprintf("%s: %s", root, err))
			continue
		}

		info, err := os.Stat(resolved)
		if err != nil || !info.IsDir() {
			problems = append(problems, fmt.Sprintf("%s: not an accessible directory", root))
			continue
		}

		if register(resolved) {
			scanned[resolved] = true

			continue
		}

		err = filepath.WalkDir(resolved, func(path string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				delete(scanned, path)
				problems = append(problems, fmt.Sprintf("%s: %s", path, walkErr))

				if entry != nil && entry.IsDir() {
					return filepath.SkipDir
				}

				return nil
			}

			if !entry.IsDir() {
				return nil
			}

			if path != resolved && excluded[entry.Name()] {
				return filepath.SkipDir
			}

			scanned[path] = true

			if _, statErr := os.Lstat(filepath.Join(path, ".git")); statErr == nil {
				if !register(path) {
					problems = append(problems, "invalid repository: "+path)
				}

				return filepath.SkipDir
			} else if !errors.Is(statErr, os.ErrNotExist) {
				delete(scanned, path)
				problems = append(problems, fmt.Sprintf("%s: %s", path, statErr))

				return filepath.SkipDir
			}

			return nil
		})
		if err != nil {
			problems = append(problems, fmt.Sprintf("%s: %s", resolved, err))
		}
	}

	return repositories, scanned, problems
}

func (p *policy) backfill(args []string) (int, error) {
	args, machine := jsonFlag(args)
	if len(args) == 0 {
		return 2, errors.New("backfill requires explicit ROOT arguments; it never scans your home implicitly")
	}

	repositories, scanned, problems := p.discover(args)
	records := []map[string]any{}
	staleWorktrees := []map[string]any{}

	for _, common := range repositories {
		rows, staleErr := p.reconcileMissingWorktrees(common)
		staleWorktrees = append(staleWorktrees, rows...)

		if staleErr != nil {
			problems = append(problems, common+": "+staleErr.Error())
		}

		state, err := p.reconcile(common)

		record := map[string]any{"common_gitdir": gitText(common), "available": err == nil}
		if err != nil {
			record["error"] = err.Error()
			problems = append(problems, common+": "+err.Error())
		} else {
			record["inventory"] = state
		}

		records = append(records, record)
	}

	staleRepositories, err := discoverStaleRepositories(scanned)
	if err != nil {
		problems = append(problems, err.Error())
	}

	code := 0
	if len(problems) > 0 {
		code = 1
	}

	return code, p.result("backfill", map[string]any{
		"complete": code == 0, "repositories": records, "errors": problems,
		"stale_worktrees": staleWorktrees, "stale_repositories": staleRepositories,
	}, machine)
}

func discoverStaleRepositories(scanned map[string]bool) ([]map[string]any, error) {
	if len(scanned) == 0 {
		return []map[string]any{}, nil
	}

	registry, err := registryDir()
	if err != nil {
		return nil, err
	}

	entries, err := os.ReadDir(registry)
	if errors.Is(err, os.ErrNotExist) {
		return []map[string]any{}, nil
	}

	if err != nil {
		return nil, err
	}

	scope := func(path string) bool {
		if !filepath.IsAbs(path) || filepath.Clean(path) != path {
			return false
		}

		// A dangling symlink can also produce ENOENT. Check the first
		// existing ancestor and require its recorded location to be intact.
		parent := filepath.Dir(path)
		for parent != filepath.Dir(parent) && missingPath(parent) {
			parent = filepath.Dir(parent)
		}

		info, err := os.Lstat(parent)
		if err != nil || !info.IsDir() {
			return false
		}

		resolved, err := filepath.EvalSymlinks(parent)
		if err != nil || resolved != parent {
			return false
		}

		if temporaryRegistryPath(path) && temporaryRegistryPath(parent) {
			return true
		}

		return scanned[parent]
	}

	var plans []staleRepository

	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}

		if plan, safe := inspectStaleRepositoryRecord(filepath.Join(registry, entry.Name()), scope); safe {
			plans = append(plans, plan)
		}
	}

	return processStaleRepositories(plans, true)
}

func (p *policy) reconcileMissingWorktrees(common string) ([]map[string]any, error) {
	state, err := p.inventory(common)
	if err != nil || state.LinkedCount == 0 {
		return nil, err
	}

	primary, ok := state.Worktrees[0]["worktree"].(gitText)
	if !ok {
		return nil, errors.New("missing primary checkout path")
	}

	var rows []map[string]any

	var failures error

	for _, entry := range state.Worktrees[1:] {
		if entry["prunable"] == nil || entry["locked"] != nil {
			continue
		}

		path, pathOK := entry["worktree"].(gitText)
		head, headOK := entry["HEAD"].(gitText)

		if !pathOK || !headOK {
			continue
		}

		destination, err := p.archiveDiscoveredWorktree(common, string(primary), string(path), string(head))
		if destination != "" {
			rows = append(rows, map[string]any{"path": path, "outcome": "archived", "archive_path": gitText(destination)})
		}

		if err != nil {
			failures = errors.Join(failures, fmt.Errorf("%s: %w", path, err))
		}
	}

	return rows, failures
}

func (p *policy) archiveDiscoveredWorktree(common, primary, path, head string) (_ string, resultErr error) {
	release, err := operationLock(common)
	if err != nil {
		return "", err
	}

	defer func() { resultErr = errors.Join(resultErr, release()) }()

	current, err := p.commonAt(primary)
	if err != nil {
		return "", err
	}

	if current != common {
		return "", errors.New("repository identity changed during discovery")
	}

	retain, err := p.staleRegistrationRetention(primary, path, head)
	if retain != "" || err != nil {
		return "", err
	}

	idle, err := p.missingCheckoutIdle(path)
	if err != nil || !idle {
		return "", err
	}

	return p.archiveStaleRegistration(primary, path, head)
}

func (p *policy) missingCheckoutIdle(path string) (bool, error) {
	// lsof's line protocol cannot distinguish literal control characters
	// and escapes in file names, so leave those registrations in place.
	if strings.ContainsRune(path, '\\') || strings.ContainsFunc(path, unicode.IsControl) {
		return false, nil
	}

	//nolint:gosec // rationale: The only dynamic argument is the current numeric user ID.
	output, err := exec.CommandContext(p.ctx, "lsof", "-nP", "-u", strconv.Itoa(os.Getuid()), "-Fn").Output()
	if err != nil {
		return false, fmt.Errorf("activity unavailable: %w", err)
	}

	for line := range strings.SplitSeq(string(output), "\n") {
		name, ok := strings.CutPrefix(line, "n")
		if ok && (within(name, path) || name == path+" (deleted)") {
			return false, nil
		}
	}

	return true, nil
}
