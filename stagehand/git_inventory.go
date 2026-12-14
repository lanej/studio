package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"

	"github.com/go-git/go-billy/v6/osfs"
	git "github.com/go-git/go-git/v6"
	"github.com/go-git/go-git/v6/plumbing"
	"github.com/go-git/go-git/v6/plumbing/cache"
	formatconfig "github.com/go-git/go-git/v6/plumbing/format/config"
	"github.com/go-git/go-git/v6/plumbing/storer"
	"github.com/go-git/go-git/v6/storage/filesystem"
	"github.com/go-git/go-git/v6/storage/filesystem/dotgit"
	"github.com/go-git/go-git/v6/x/plumbing/worktree"
)

var errInvalidRepositoryMarker = errors.New("invalid Git repository marker")

func readInventoryMetadata(path string) (_ string, resultErr error) {
	//nolint:gosec // rationale: Read only the metadata path selected by repository discovery or Git worktree inventory.
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return "", err
	}

	defer func() { resultErr = errors.Join(resultErr, file.Close()) }()

	info, err := file.Stat()
	if err != nil {
		return "", err
	}

	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("git metadata is not a regular file: %s", path)
	}

	const maxMetadata = 1 << 20

	data, err := io.ReadAll(io.LimitReader(file, maxMetadata+1))
	if err != nil {
		return "", err
	}

	if len(data) > maxMetadata {
		return "", fmt.Errorf("git metadata is too large: %s", path)
	}

	return string(data), nil
}

func inventoryGitDirectory(marker string) (string, error) {
	info, err := os.Stat(marker)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", errors.Join(errInvalidRepositoryMarker, err)
		}

		return "", err
	}

	if info.IsDir() {
		return filepath.EvalSymlinks(marker)
	}

	if !info.Mode().IsRegular() {
		return "", errInvalidRepositoryMarker
	}

	contents, err := readInventoryMetadata(marker)
	if err != nil {
		return "", err
	}

	target, ok := strings.CutPrefix(strings.TrimRight(contents, "\r\n"), "gitdir: ")
	if !ok || target == "" {
		return "", errInvalidRepositoryMarker
	}

	return metadataTarget(filepath.Dir(marker), target)
}

func metadataTarget(parent, target string) (string, error) {
	if filepath.IsAbs(target) {
		return target, nil
	}

	path := parent + string(filepath.Separator) + target

	resolved, err := filepath.EvalSymlinks(path)
	if errors.Is(err, os.ErrNotExist) {
		return canonical(path)
	}

	return resolved, err
}

func inventoryCommonDirectory(admin string) (string, error) {
	raw, err := readInventoryMetadata(filepath.Join(admin, "commondir"))
	if errors.Is(err, os.ErrNotExist) {
		return filepath.EvalSymlinks(admin)
	}

	if err != nil {
		return "", err
	}

	target := strings.TrimRight(raw, "\r\n")
	if target == "" {
		return "", fmt.Errorf("empty commondir in %s", admin)
	}

	path, err := metadataTarget(admin, target)
	if err != nil {
		return "", err
	}

	return filepath.EvalSymlinks(path)
}

func verifyInventoryOwnership(paths ...string) error {
	uid := os.Geteuid()

	for _, path := range paths {
		//nolint:gosec // rationale: Check ownership of the exact path selected for repository inspection.
		info, err := os.Stat(path)
		if err != nil {
			return err
		}

		owner, ok := info.Sys().(*syscall.Stat_t)
		if !ok || int(owner.Uid) != uid {
			return fmt.Errorf("cannot confirm ownership of Git repository path %s", path)
		}
	}

	return nil
}

func validateInventoryLayout(common string) error {
	for _, name := range []string{"objects", "refs"} {
		path := filepath.Join(common, name)

		//nolint:gosec // rationale: Check the expected directory beneath the common Git directory.
		info, err := os.Stat(path)
		if err != nil {
			return err
		}

		if !info.IsDir() {
			return fmt.Errorf("expected Git repository directory at %s", path)
		}

		const searchPermission = 1
		if accessErr := syscall.Access(path, searchPermission); accessErr != nil {
			return fmt.Errorf("access Git repository directory %s: %w", path, accessErr)
		}
	}

	return nil
}

func inspectDiscoveryRepository(marker string, requireBare bool) (_ string, resultErr error) {
	admin, err := inventoryGitDirectory(marker)
	if err != nil {
		return "", err
	}

	if _, headErr := os.Stat(filepath.Join(admin, "HEAD")); headErr != nil {
		if errors.Is(headErr, os.ErrNotExist) {
			return "", errors.Join(errInvalidRepositoryMarker, headErr)
		}

		return "", headErr
	}

	common, err := inventoryCommonDirectory(admin)
	if err != nil {
		return "", err
	}

	if ownerErr := verifyInventoryOwnership(marker, admin, common); ownerErr != nil {
		return "", ownerErr
	}

	if !requireBare {
		if ownerErr := verifyInventoryOwnership(filepath.Dir(marker)); ownerErr != nil {
			return "", ownerErr
		}
	}

	repo, err := openInventoryRepository(admin, common)
	if err != nil {
		return "", err
	}

	defer func() { resultErr = errors.Join(resultErr, repo.Close()) }()

	if requireBare {
		cfg, cfgErr := repo.Config()
		if cfgErr != nil {
			return "", cfgErr
		}

		if bare, bareErr := inventoryIsBare(common, cfg, true); bareErr != nil || !bare {
			return "", bareErr
		}
	}

	return common, nil
}

func inventoryStorage(admin, common string, objectFormat formatconfig.ObjectFormat) *filesystem.Storage {
	adminFS := osfs.New(admin, osfs.WithBoundOS())
	commonFS := osfs.New(common, osfs.WithBoundOS())

	return filesystem.NewStorageWithOptions(dotgit.NewRepositoryFilesystem(adminFS, commonFS), cache.NewObjectLRUDefault(), filesystem.Options{ObjectFormat: objectFormat})
}

func openInventoryRepository(admin, common string) (*git.Repository, error) {
	if err := validateInventoryLayout(common); err != nil {
		return nil, err
	}

	if _, err := readInventoryMetadata(filepath.Join(admin, "HEAD")); err != nil {
		return nil, err
	}

	storage := inventoryStorage(admin, common, "")

	repo, err := git.Open(storage, nil)
	if err != nil {
		return nil, errors.Join(err, storage.Close())
	}

	return repo, nil
}

func validateLinkedInventoryDirectory(common string) error {
	entries, err := os.ReadDir(filepath.Join(common, "worktrees"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		return err
	}

	for _, entry := range entries {
		if entry.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("cannot account for symlinked Git worktree registration %q", entry.Name())
		}
	}

	return nil
}

func (p *policy) inventory(directory string) (_ inventory, resultErr error) {
	if err := verifyInventoryOwnership(directory); err != nil {
		return inventory{}, err
	}

	repo, err := openInventoryRepository(directory, directory)
	if err != nil {
		return inventory{}, err
	}

	defer func() { resultErr = errors.Join(resultErr, repo.Close()) }()

	cfg, err := repo.Config()
	if err != nil {
		return inventory{}, err
	}

	if validateErr := validateLinkedInventoryDirectory(directory); validateErr != nil {
		return inventory{}, validateErr
	}

	manager, err := worktree.New(repo.Storer)
	if err != nil {
		return inventory{}, err
	}

	names, err := manager.List()
	if err != nil {
		return inventory{}, err
	}

	bare, err := inventoryIsBare(directory, cfg, filepath.Base(directory) != ".git")
	if err != nil {
		return inventory{}, err
	}

	primary := map[string]any{"worktree": gitText(strings.TrimSuffix(directory, string(filepath.Separator)+".git"))}
	if bare {
		primary["bare"] = true
	} else if err := inventoryHead(primary, repo.Storer, cfg.Extensions.ObjectFormat); err != nil {
		return inventory{}, err
	}

	linked := make([]map[string]any, 0, len(names))
	for _, name := range names {
		if err := p.ctx.Err(); err != nil {
			return inventory{}, err
		}

		row, err := linkedInventory(directory, name, cfg.Extensions.ObjectFormat)
		if err != nil {
			return inventory{}, fmt.Errorf("inspect Git worktree %q: %w", name, err)
		}

		if row != nil {
			linked = append(linked, row)
		}
	}

	sort.SliceStable(linked, func(i, j int) bool {
		return fmt.Sprint(linked[i]["worktree"]) < fmt.Sprint(linked[j]["worktree"])
	})

	return inventory{LinkedCount: len(linked), Worktrees: append([]map[string]any{primary}, linked...)}, nil
}

func linkedInventory(common, name string, objectFormat formatconfig.ObjectFormat) (_ map[string]any, resultErr error) {
	admin := filepath.Join(common, "worktrees", name)

	backlink, err := readInventoryMetadata(filepath.Join(admin, "gitdir"))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}

	if err != nil {
		return nil, err
	}

	target := strings.TrimRight(backlink, " \t\r\n\v\f")
	if target == "" {
		return nil, nil
	}

	path, err := metadataTarget(admin, strings.TrimSuffix(target, string(filepath.Separator)+".git"))
	if err != nil {
		return nil, err
	}

	row := map[string]any{"worktree": gitText(path)}

	lock, lockErr := readInventoryMetadata(filepath.Join(admin, "locked"))
	switch {
	case lockErr == nil:
		reason := strings.Trim(lock, " \t\r\n\v\f")
		if reason == "" {
			row["locked"] = true
		} else {
			row["locked"] = gitText(reason)
		}
	case errors.Is(lockErr, os.ErrNotExist):
		backlinkPath, targetErr := metadataTarget(admin, strings.TrimRight(backlink, "\r\n"))
		if targetErr != nil {
			return nil, targetErr
		}

		//nolint:gosec // rationale: Probe the exact backlink to classify the registration without opening checkout contents.
		_, statErr := os.Stat(backlinkPath)
		if errors.Is(statErr, os.ErrNotExist) {
			row["prunable"] = gitText("gitdir file points to non-existent location")
		} else if statErr != nil {
			return nil, statErr
		}
	default:
		return nil, lockErr
	}

	//nolint:gosec // rationale: Inspect only HEAD in the linked registration enumerated by go-git.
	if _, err := os.Stat(filepath.Join(admin, "HEAD")); errors.Is(err, os.ErrNotExist) {
		row["HEAD"] = zeroInventoryHead(objectFormat)

		return row, nil
	} else if err != nil {
		return nil, err
	}

	storage := inventoryStorage(admin, common, objectFormat)

	defer func() { resultErr = errors.Join(resultErr, storage.Close()) }()

	return row, inventoryHead(row, storage, objectFormat)
}

func inventoryHead(row map[string]any, storage storer.ReferenceStorer, objectFormat formatconfig.ObjectFormat) error {
	raw, err := storage.Reference(plumbing.HEAD)
	if err != nil {
		return err
	}

	if raw.Type() == plumbing.HashReference {
		row["HEAD"] = gitText(raw.Hash().String())
		row["detached"] = true

		return nil
	}

	head, err := storer.ResolveReference(storage, plumbing.HEAD)
	if errors.Is(err, plumbing.ErrReferenceNotFound) {
		row["HEAD"] = zeroInventoryHead(objectFormat)
		row["branch"] = gitText(raw.Target())

		return nil
	}

	if err != nil {
		return err
	}

	row["HEAD"] = gitText(head.Hash().String())
	row["branch"] = gitText(head.Name())

	return nil
}

func zeroInventoryHead(objectFormat formatconfig.ObjectFormat) gitText {
	if objectFormat == formatconfig.SHA256 {
		return gitText(strings.Repeat("0", 64))
	}

	return gitText(strings.Repeat("0", 40))
}
