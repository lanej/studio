package main

import "context"

// archiveSessionRepository supplies a fresh snapshot, including unarchived sessions
// needed to protect shared checkouts. Unavailable or incomplete data is an error,
// never an empty successful snapshot. Implementations do not modify the sessions.
type archiveSessionRepository interface {
	List(context.Context) ([]archivedSession, error)
}

func (p *policy) observeTaskOwners(rows []map[string]any) error {
	owners := map[string][]map[string]any{}

	for _, row := range rows {
		owner, valid := row["owner_id"].(string)
		row["owner_status"] = "untracked"

		if row["agent"] == "codex" && valid && owner != "" {
			row["owner_status"] = "unavailable"
			owners[owner] = append(owners[owner], row)
		}
	}

	if len(owners) == 0 {
		return nil
	}

	sessions, err := p.archiveSessions.List(p.ctx)
	if err != nil {
		return err
	}

	observed := make(map[string]string, len(sessions))

	for _, session := range sessions {
		status := "unarchived"
		if session.Archived {
			status = "archived"
		}

		observed[session.ID] = status
	}

	for owner, tasks := range owners {
		status := observed[owner]
		if status == "" {
			status = "not_found"
		}

		for _, row := range tasks {
			row["owner_status"] = status
		}
	}

	return nil
}
