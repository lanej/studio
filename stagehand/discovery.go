package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"unicode"
)

func (p *policy) discover(roots []string) ([]string, map[string]bool, []string, error) {
	seen := map[string]bool{}
	repositories := []string{}
	scanned := map[string]bool{}
	problems := []string{}

	var scanErr error

	register := func(common string) {
		if !seen[common] {
			seen[common] = true
			repositories = append(repositories, common)
		}
	}
	excluded := map[string]bool{".git": true, "node_modules": true, ".venv": true, "target": true, ".worktrees": true, ".treehouse": true, "__pycache__": true}

	for _, root := range roots {
		resolved, err := canonical(root)
		if err != nil {
			scanErr = errors.Join(scanErr, fmt.Errorf("discover %s: %w", root, err))
			continue
		}

		info, err := os.Stat(resolved)
		if err != nil {
			scanErr = errors.Join(scanErr, fmt.Errorf("discover %s: %w", root, err))
			continue
		}

		if !info.IsDir() {
			scanErr = errors.Join(scanErr, fmt.Errorf("discovery root is not a directory: %s", root))
			continue
		}

		err = filepath.WalkDir(resolved, func(path string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				delete(scanned, path)

				scanErr = errors.Join(scanErr, walkErr)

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

			marker := filepath.Join(path, ".git")
			if _, statErr := os.Lstat(marker); statErr == nil {
				common, gitErr := p.discoveryCommon(path, marker)
				if gitErr == nil {
					register(common)

					return filepath.SkipDir
				}

				delete(scanned, path)

				invalid, inspectErr := invalidDiscoveryMarker(marker)
				if invalid {
					problems = append(problems, fmt.Sprintf("invalid repository %s: %s", path, gitErr))
				} else {
					scanErr = errors.Join(scanErr, fmt.Errorf("discover %s: %w", path, errors.Join(gitErr, inspectErr)))
				}
			} else if !errors.Is(statErr, os.ErrNotExist) {
				delete(scanned, path)

				scanErr = errors.Join(scanErr, statErr)

				return filepath.SkipDir
			} else if bareRepositoryCandidate(path) {
				bare, gitErr := p.git(path, false, "rev-parse", "--is-bare-repository")
				if gitErr != nil {
					delete(scanned, path)

					scanErr = errors.Join(scanErr, fmt.Errorf("discover bare repository %s: %w", path, gitErr))
				}

				if bare == "true" {
					register(path)

					return filepath.SkipDir
				}
			}

			return nil
		})
		if err != nil {
			scanErr = errors.Join(scanErr, err)
		}
	}

	return repositories, scanned, problems, scanErr
}

func (p *policy) discoveryCommon(directory, marker string) (string, error) {
	if _, err := p.workingGit(directory, "rev-parse", "--resolve-git-dir", marker); err != nil {
		return "", err
	}

	return p.commonAt(directory)
}

func invalidDiscoveryMarker(marker string) (bool, error) {
	info, err := os.Stat(marker)
	if err != nil {
		return errors.Is(err, os.ErrNotExist), err
	}

	if info.IsDir() {
		return missingGitHead(marker)
	}

	if !info.Mode().IsRegular() {
		return true, nil
	}

	//nolint:gosec // rationale: Read the Git marker selected by the discovery walk.
	file, err := os.Open(marker)
	if err != nil {
		return false, err
	}

	line, readErr := bufio.NewReader(file).ReadSlice('\n')
	if closeErr := file.Close(); closeErr != nil {
		return false, closeErr
	}

	if readErr != nil && !errors.Is(readErr, io.EOF) {
		return false, readErr
	}

	target, valid := strings.CutPrefix(strings.TrimRight(string(line), "\r\n"), "gitdir: ")
	if !valid || target == "" {
		return true, nil
	}

	if !filepath.IsAbs(target) {
		target = filepath.Dir(marker) + string(filepath.Separator) + target
	}

	return missingGitHead(target)
}

func missingGitHead(directory string) (bool, error) {
	_, err := os.Stat(filepath.Join(directory, "HEAD"))

	return errors.Is(err, os.ErrNotExist), err
}

func bareRepositoryCandidate(path string) bool {
	head, err := os.Lstat(filepath.Join(path, "HEAD"))
	if err != nil || !head.Mode().IsRegular() {
		return false
	}

	objects, err := os.Stat(filepath.Join(path, "objects"))

	return err == nil && objects.IsDir()
}

type discoveryRefresh struct {
	worktrees    []map[string]any
	repositories []map[string]any
	warnings     []string
}

func (p *policy) refreshDiscovery() (discoveryRefresh, error) {
	result := discoveryRefresh{worktrees: []map[string]any{}}

	home, err := os.UserHomeDir()
	if err != nil {
		return result, err
	}

	var roots []string

	for _, name := range []string{"src", ".files"} {
		root := filepath.Join(home, name)
		if _, statErr := os.Lstat(root); !errors.Is(statErr, os.ErrNotExist) {
			roots = append(roots, root)
		}
	}

	repositories, scanned, problems, scanErr := p.discover(roots)
	result.warnings = problems

	if scanErr != nil {
		return result, scanErr
	}

	for _, common := range repositories {
		rows, staleErr := p.reconcileMissingWorktrees(common, false)
		result.worktrees = append(result.worktrees, rows...)

		if staleErr != nil {
			result.warnings = append(result.warnings, common+": "+staleErr.Error())
		}

		record, recordErr := registryPath(common)
		if recordErr != nil {
			return result, recordErr
		}

		if _, statErr := os.Lstat(record); errors.Is(statErr, os.ErrNotExist) {
			if _, reconcileErr := p.reconcile(common); reconcileErr != nil {
				return result, reconcileErr
			}
		} else if statErr != nil {
			return result, statErr
		}
	}

	result.repositories, err = discoverStaleRepositories(scanned)

	return result, err
}

func discoverStaleRepositories(scanned map[string]bool) ([]map[string]any, error) {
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

func (p *policy) reconcileMissingWorktrees(common string, lockHeld bool) ([]map[string]any, error) {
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

		destination, err := p.archiveDiscoveredWorktree(common, string(primary), string(path), string(head), lockHeld)
		if destination != "" {
			rows = append(rows, map[string]any{"path": path, "outcome": "archived", "archive_path": gitText(destination)})
		}

		if err != nil {
			failures = errors.Join(failures, fmt.Errorf("%s: %w", path, err))
		}
	}

	return rows, failures
}

func (p *policy) archiveDiscoveredWorktree(common, primary, path, head string, lockHeld bool) (_ string, resultErr error) {
	if !lockHeld {
		release, err := operationLock(common)
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return "", nil
		}

		if err != nil {
			return "", err
		}

		defer func() { resultErr = errors.Join(resultErr, release()) }()
	}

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
