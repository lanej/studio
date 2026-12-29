package main

import (
	"fmt"
	"time"
)

// This diagnostic is not a release decision. Archive eligibility and the fresh
// apply-time registration checks remain the authority for removing a task.
func describeTaskProtection(t task, sessions map[string]archivedSession, runtimeOwners map[string]codexOwnerObservation, available bool, now time.Time, staleHours int64) string {
	switch t.State {
	case taskCreating:
		return "task creation pending"
	case taskUncertain:
		return "task identity uncertain"
	case taskFinished, taskRemoved, taskFailed, taskActive:
		// Archived protection can survive a finished lifecycle record.
	default:
		return "task state unknown"
	}

	if t.Agent != "codex" || t.OwnerID == "" {
		return "task owner untracked"
	}

	live, observed := runtimeOwners[t.OwnerID]
	if observed && live.runtime == "active" {
		return "task running"
	}

	session, found := sessions[t.OwnerID]

	if !available || !found {
		if observed && live.runtime == "idle" {
			return "owner idle; activity age unknown"
		}

		if observed && live.runtime == "notLoaded" {
			return "owner unloaded; activity age unknown"
		}

		if !available {
			return "task activity unknown"
		}

		return "task owner not found"
	}

	if observed && live.archived != session.Archived {
		return "owner archival state changed; protected"
	}

	state := "owner unarchived"
	if session.Archived {
		state = "owner archived; protected"
	} else if observed && live.runtime == "idle" {
		state = "owner idle"
	} else if observed && live.runtime == "notLoaded" {
		state = "owner unloaded"
	}

	if session.UpdatedAt > 0 && !time.Unix(session.UpdatedAt, 0).After(now) {
		hours := int64(now.Sub(time.Unix(session.UpdatedAt, 0)) / time.Hour)
		if hours >= staleHours && !session.Archived {
			state += "; stale"
		}

		if hours >= 24 {
			return fmt.Sprintf("%s (%dd %dh since activity)", state, hours/24, hours%24)
		}

		if hours >= 0 {
			return fmt.Sprintf("%s (%dh since activity)", state, hours)
		}
	}

	return state
}
