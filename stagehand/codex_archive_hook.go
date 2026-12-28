package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"time"

	codex "github.com/zealbase/codex-app-server-go"
)

func (p *policy) codexArchiveHook(args []string) (int, error) {
	if len(args) != 0 {
		return 2, errors.New("unexpected Codex archive hook arguments")
	}

	socket, err := codexAppServerSocket()
	if err != nil {
		return 1, err
	}

	if socket == "" {
		return 1, errors.New("local Codex App Server socket is unavailable")
	}

	err = p.receiveCodexArchives(socket)

	return 0, err
}

func (p *policy) receiveCodexArchives(socket string) (resultErr error) {
	ctx, cancel := context.WithTimeout(p.ctx, 3*time.Second)
	client, err := codex.New(codex.WithUnixSocketWSTransport(ctx, socket))

	cancel()

	if err != nil {
		return err
	}

	defer func() { resultErr = errors.Join(resultErr, client.Close()) }()

	subscription := client.Events()
	defer subscription.Close()

	return p.runCodexArchiveHook(subscription.C())
}

func (p *policy) runCodexArchiveHook(events <-chan codex.Event) error {
	pending, err := p.codexArchiveSchedule("")
	if err != nil {
		return err
	}

	if _, err := fmt.Fprintln(os.Stdout, "Listening for Codex archive events."); err != nil {
		return err
	}

	timer := time.NewTimer(0)
	timer.Stop()

	defer timer.Stop()

	for {
		var due <-chan time.Time

		owner := nextArchiveOwner(pending)
		if owner != "" {
			timer.Reset(time.Until(pending[owner]))
			due = timer.C
		}

		select {
		case <-p.ctx.Done():
			return nil
		case <-due:
			delete(pending, owner)

			if err := p.pruneCodexArchiveOwner(owner); err != nil {
				// A single failed prune must not stop delivery for other owners.
				if _, logErr := fmt.Fprintln(os.Stderr, "Codex archive prune:", err); logErr != nil {
					return errors.Join(err, logErr)
				}
			}
		case event, ok := <-events:
			if !ok {
				return errors.New("archive event stream from Codex App Server closed")
			}

			timer.Stop()

			if err := p.scheduleCodexArchive(pending, event); err != nil {
				return err
			}
		}
	}
}

func nextArchiveOwner(pending map[string]time.Time) string {
	var owner string

	for id, due := range pending {
		if owner == "" || due.Before(pending[owner]) {
			owner = id
		}
	}

	return owner
}

func (p *policy) scheduleCodexArchive(pending map[string]time.Time, event codex.Event) error {
	switch value := event.Value.(type) {
	case codex.ThreadArchivedEvent:
		if !codexThreadID.MatchString(value.ThreadID) {
			return nil
		}

		scheduled, err := p.codexArchiveSchedule(value.ThreadID)
		if err != nil {
			return err
		}

		if due, ok := scheduled[value.ThreadID]; ok {
			pending[value.ThreadID] = due
		}
	case codex.ThreadUnarchivedEvent:
		delete(pending, value.ThreadID)
	}

	return nil
}

// Read durable timestamps on connection and on archive events. A one-shot
// timer per next due owner enforces the grace period without scanning on idle.
func (p *policy) codexArchiveSchedule(owner string) (map[string]time.Time, error) {
	pending := make(map[string]time.Time)

	config, err := readSettings()
	if err != nil || !config.ArchiveCleanup.isEnabled() {
		return pending, err
	}

	grace, err := archiveGrace(config.ArchiveCleanup)
	if err != nil {
		return nil, err
	}

	tasks, err := loadTasks()
	if err != nil {
		return nil, err
	}

	owners := make(map[string]bool)

	for _, t := range tasks {
		if t.State == taskActive && t.Agent == "codex" && codexThreadID.MatchString(t.OwnerID) && (owner == "" || owner == t.OwnerID) {
			owners[t.OwnerID] = true
		}
	}

	if len(owners) == 0 {
		return pending, nil
	}

	sessions, err := p.archiveSessions.List(p.ctx)
	if err != nil {
		return nil, err
	}

	for _, thread := range sessions {
		if owners[thread.ID] && thread.Archived && thread.ArchivedAt > 0 {
			due := time.Unix(max(thread.ArchivedAt, thread.UpdatedAt), 0).Add(grace)
			pending[thread.ID] = due
		}
	}

	return pending, nil
}

func (p *policy) pruneCodexArchiveOwner(owner string) error {
	tasks, err := loadTasks()
	if err != nil {
		return err
	}

	owned := make([]task, 0)

	for _, t := range tasks {
		if t.State == taskActive && t.Agent == "codex" && t.OwnerID == owner {
			owned = append(owned, t)
		}
	}

	reports, err := p.taskReports(owned)
	if err != nil {
		return err
	}

	paths := make([]string, 0, len(reports))

	for _, report := range reports {
		if path, ok := report["observed_path"].(gitText); ok && report["observation"] == "available" {
			paths = append(paths, string(path))
		}
	}

	slices.Sort(paths)

	request := *p
	request.archiveHookOwner = owner
	// Allow a started prune to finish removal or restore its Git lock on shutdown.
	request.ctx = context.WithoutCancel(p.ctx)

	for _, path := range slices.Compact(paths) {
		select {
		case <-p.ctx.Done():
			return nil
		default:
		}

		status, err := request.prune([]string{"--worktree", path, "--apply"})
		if err != nil {
			return fmt.Errorf("prune %q: %w", path, err)
		}

		if status != 0 {
			return fmt.Errorf("prune %q exited %d", path, status)
		}
	}

	return nil
}
