package main

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Archive cleanup is opt-in because archival changes the lifetime of task protection.
type archiveSettings struct {
	Enabled     *bool  `json:"enabled,omitempty"`
	GracePeriod string `json:"grace_period,omitempty"`
}

// Preserve an omitted switch across unrelated edits. Dotfiles supplies a default
// only when the user has not explicitly turned archive cleanup on or off.
func (config archiveSettings) isEnabled() bool {
	return config.Enabled != nil && *config.Enabled
}

type archivedSession struct {
	ID         string
	Path       string
	Archived   bool
	ArchivedAt int64
	UpdatedAt  int64
}

func archiveGrace(config archiveSettings) (time.Duration, error) {
	value := config.GracePeriod
	if value == "" {
		value = "0"
	}

	if strings.HasSuffix(value, "d") {
		days, err := strconv.ParseUint(strings.TrimSuffix(value, "d"), 10, 16)
		if err != nil {
			return 0, fmt.Errorf("invalid archive grace period: %w", err)
		}

		return time.Duration(days) * 24 * time.Hour, nil
	}

	duration, err := time.ParseDuration(value)
	if err != nil || duration < 0 {
		return 0, fmt.Errorf("invalid archive grace period %q: use 0 or a nonnegative duration such as 24h or 7d", value)
	}

	return duration, nil
}

func archiveEligible(t task, sessions []archivedSession, now time.Time, grace time.Duration) bool {
	if t.Agent != "codex" || t.OwnerID == "" {
		return false
	}

	ownerArchived := false

	for _, session := range sessions {
		if session.ID == t.OwnerID {
			since := max(session.ArchivedAt, session.UpdatedAt)
			ownerArchived = session.Archived && session.ArchivedAt > 0 && !now.Before(time.Unix(since, 0).Add(grace))
		}

		if session.Archived {
			continue
		}

		path, err := canonical(session.Path)
		if err != nil {
			return false
		}

		if within(path, string(t.Path)) {
			return false
		}
	}

	return ownerArchived
}

func (p *policy) archiveProtected(t task) (bool, error) {
	reports, err := p.taskReports([]task{t})
	if err != nil {
		return true, err
	}

	if len(reports) != 1 || reports[0]["observation"] != "available" {
		return true, nil
	}

	observed, ok := reports[0]["observed_path"].(gitText)
	if !ok {
		return true, errors.New("archived task path unavailable")
	}

	t.Path = observed

	config, err := readSettings()
	if err != nil {
		return true, err
	}

	if !config.ArchiveCleanup.isEnabled() {
		return true, nil
	}

	grace, err := archiveGrace(config.ArchiveCleanup)
	if err != nil {
		return true, err
	}

	sessions, err := p.archiveSessions.List(p.ctx)
	if err != nil {
		return true, err
	}

	return !archiveEligible(t, sessions, time.Now(), grace), nil
}
