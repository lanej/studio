package main

import (
	"bytes"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type cleanupSession struct {
	ID        gitText `json:"id"`
	Title     gitText `json:"title"`
	UpdatedAt int64   `json:"updated_at"`
	Archived  bool    `json:"archived"`
}

// Match the ordered, read-only SQLite export once. Index the checkout paths
// rather than repeatedly walking every historical thread for each checkout.
func cleanupSessions(scratch string) ([][]cleanupSession, error) {
	paths, err := nulFields(filepath.Join(scratch, "session-paths"))
	if err != nil {
		return nil, err
	}

	//nolint:gosec // rationale: The export lives in the private cleanup directory.
	raw, err := os.ReadFile(filepath.Join(scratch, "codex-raw"))
	if err != nil {
		return nil, err
	}

	rows := make([][]cleanupSession, len(paths))
	byPath := make(map[string][]int)

	for i, path := range paths {
		rows[i] = []cleanupSession{}

		byPath[path] = append(byPath[path], i)
		if physical, err := canonical(path); err == nil && physical != path {
			byPath[physical] = append(byPath[physical], i)
		}
	}

	matches := make(map[string]map[int]bool)

	for line := range bytes.Lines(raw) {
		fields := strings.Split(strings.TrimSuffix(string(line), "\n"), "\t")
		if len(fields) != 5 {
			continue
		}

		key := fields[0]
		if _, seen := matches[key]; !seen {
			indices := make(map[int]bool)
			matches[key] = indices

			cwd, err := hex.DecodeString(key)
			if err != nil || !filepath.IsAbs(string(cwd)) {
				continue
			}

			physical, pathErr := canonical(string(cwd))
			if pathErr != nil {
				physical = ""
			}

			for _, path := range []string{string(cwd), physical} {
				for path != "" && path != "/" {
					for _, index := range byPath[path] {
						indices[index] = true
					}

					path = filepath.Dir(path)
				}
			}
		}

		if len(matches[key]) == 0 {
			continue
		}

		title, titleErr := hex.DecodeString(fields[1])
		id, idErr := hex.DecodeString(fields[2])

		updated, timeErr := strconv.ParseInt(fields[3], 10, 64)
		if titleErr != nil || len(title) == 0 || idErr != nil || timeErr != nil || updated < 0 || (fields[4] != "0" && fields[4] != "1") {
			continue
		}

		for i := range matches[key] {
			rows[i] = append(rows[i], cleanupSession{gitText(id), gitText(title), updated, fields[4] == "1"})
		}
	}

	return rows, nil
}

func cleanupSessionTitles(args []string) error {
	if len(args) != 1 {
		return errors.New("expected cleanup scratch directory")
	}

	rows, err := cleanupSessions(args[0])
	if err != nil {
		return err
	}

	for _, sessions := range rows {
		title := "-"
		if len(sessions) > 0 {
			title = strings.Map(func(r rune) rune {
				switch {
				case r == '\t' || r == '\r' || r == '\n':
					return ' '
				case r < ' ' || r == 127:
					return -1
				default:
					return r
				}
			}, string(sessions[0].Title))

			if chars := []rune(title); len(chars) > 48 {
				title = string(chars[:45]) + "..."
			}
		}

		if len(sessions) > 1 {
			title += fmt.Sprintf(" (+%d more)", len(sessions)-1)
		}

		if _, err := fmt.Fprintf(os.Stdout, "%s\x00", title); err != nil {
			return err
		}
	}

	return nil
}
