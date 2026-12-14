package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/go-git/gcfg/v2"
	"github.com/go-git/go-git/v6/config"
)

// The go-git config model does not distinguish an implicit boolean from an
// empty value. Read the layout-critical setting with go-git's config parser.
func inventoryIsBare(common string, cfg *config.Config) (bool, error) {
	bare := false
	if err := readInventoryBareConfig(filepath.Join(common, "config"), &bare, 0); err != nil {
		return false, err
	}

	if cfg.Extensions.WorktreeConfig {
		if err := readInventoryBareConfig(filepath.Join(common, "config.worktree"), &bare, 0); err != nil {
			return false, err
		}
	}

	return bare, nil
}

func readInventoryBareConfig(path string, bare *bool, depth int) error {
	const maxIncludeDepth = 10
	if depth > maxIncludeDepth {
		return fmt.Errorf("git config include depth exceeded at %s", path)
	}

	data, err := readInventoryMetadata(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		return err
	}

	return gcfg.ReadWithOptions(strings.NewReader(data), gcfg.WithCallback(func(entry gcfg.Event) error {
		section := strings.ToLower(entry.Section)
		key := strings.ToLower(entry.Key)

		switch {
		case section == "includeif" && key == "path":
			return fmt.Errorf("cannot resolve conditional Git config include in %s", path)
		case section == "include" && !entry.HasSubsection && key == "path":
			return readInventoryInclude(path, entry.Value, bare, depth+1)
		case depth > 0 && (section == "extensions" || (section == "core" && key == "repositoryformatversion")) && key != "":
			return fmt.Errorf("cannot resolve Git repository format from included config %s", path)
		case section == "core" && !entry.HasSubsection && key == "bare":
			value, parseErr := parseInventoryBare(entry)
			if parseErr != nil {
				return parseErr
			}

			*bare = value
		}

		return nil
	}))
}

func readInventoryInclude(including, target string, bare *bool, depth int) error {
	if suffix, ok := strings.CutPrefix(target, "~/"); ok {
		home, err := os.UserHomeDir()
		if err != nil {
			return err
		}

		target = filepath.Join(home, suffix)
	} else if target == "" || strings.HasPrefix(target, "~") || strings.HasPrefix(target, "%(") {
		return fmt.Errorf("cannot resolve Git config include %q in %s", target, including)
	}

	path, err := metadataTarget(filepath.Dir(including), target)
	if err != nil {
		return err
	}

	return readInventoryBareConfig(path, bare, depth)
}

func parseInventoryBare(entry gcfg.Event) (bool, error) {
	if entry.BlankValue {
		return true, nil
	}

	switch strings.ToLower(entry.Value) {
	case "true", "yes", "on":
		return true, nil
	case "", "false", "no", "off":
		return false, nil
	default:
		number, err := strconv.ParseInt(entry.Value, 0, 32)
		if err != nil {
			return false, fmt.Errorf("invalid core.bare value %q", entry.Value)
		}

		return number != 0, nil
	}
}
