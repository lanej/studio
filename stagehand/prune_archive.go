package main

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"time"
)

var errArchiveIndexUnavailable = errors.New("archive index unavailable")

// The preview pins eligible tasks by exact checkout and registration. Apply
// passes the same pins back to the cleanup engine and checks them again.
type pruneArchiveCandidate struct {
	task        task
	archiveNote string
}

func (p *policy) pruneArchivedCandidates(config archiveSettings) (map[string]pruneArchiveCandidate, error) {
	if !config.isEnabled() {
		return nil, nil
	}

	grace, err := archiveGrace(config)
	if err != nil {
		return nil, err
	}

	tasks, err := loadTasks()
	if err != nil {
		return nil, err
	}

	sessions, err := p.archiveSessions.List(p.ctx)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", errArchiveIndexUnavailable, err)
	}

	archivedAt := make(map[string]int64, len(sessions))
	for _, session := range sessions {
		if session.Archived {
			archivedAt[session.ID] = session.ArchivedAt
		}
	}

	candidates := make(map[string]pruneArchiveCandidate)
	eligibleTasks := []task{}

	for _, t := range tasks {
		if t.State != taskActive || t.Agent != "codex" || archivedAt[t.OwnerID] <= 0 {
			continue
		}

		if p.archiveHookOwner != "" && t.OwnerID != p.archiveHookOwner {
			continue
		}

		eligibleTasks = append(eligibleTasks, t)
	}

	reports, err := p.taskReports(eligibleTasks)
	if err != nil {
		return nil, err
	}

	for i, t := range eligibleTasks {
		if reports[i]["observation"] != "available" {
			continue
		}

		path, ok := reports[i]["observed_path"].(gitText)
		if !ok {
			return nil, errors.New("archive task path unavailable")
		}

		t.Path = path

		now := time.Now()
		if archiveEligible(t, sessions, now, grace) {
			stamp := time.Unix(archivedAt[t.OwnerID], 0).UTC()
			ageHours := int64(now.Sub(stamp) / time.Hour)
			note := fmt.Sprintf("%s (%dd %dh ago)", stamp.Format(time.RFC3339), ageHours/24, ageHours%24)
			candidates[string(path)] = pruneArchiveCandidate{task: t, archiveNote: note}
		}
	}

	return candidates, nil
}

func (p *policy) pruneArchivedOwner(path, expectedID string) (bool, error) {
	selected, err := p.selectForceTask(path, path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}

	if err != nil || selected.ID != expectedID || selected.State != taskActive || selected.Agent != "codex" {
		return false, err
	}

	hookOwner := os.Getenv("WORKTREE_MANAGER_ARCHIVE_HOOK_OWNER")
	if hookOwner != "" && selected.OwnerID != hookOwner {
		return false, nil
	}

	protected, err := p.archiveProtected(selected)
	if err != nil || protected {
		return false, err
	}

	return p.appServerConfirmsArchive(selected.OwnerID, hookOwner != "")
}

func archiveCandidateFields(candidates map[string]pruneArchiveCandidate) []string {
	if len(candidates) == 0 {
		return nil
	}

	fields := make([]string, 0, len(candidates)*3)
	for _, path := range slices.Sorted(maps.Keys(candidates)) {
		row := candidates[path]
		fields = append(fields, path, row.task.ID, row.archiveNote)
	}

	return fields
}
