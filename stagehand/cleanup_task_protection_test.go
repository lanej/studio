package main

import (
	"testing"
	"time"
)

func TestTaskProtectionDescription(t *testing.T) {
	t.Parallel()

	now := time.Unix(2000000, 0)
	owner := task{Agent: "codex", OwnerID: "thread", State: taskActive}
	session := archivedSession{ID: "thread", UpdatedAt: now.Add(-16 * 24 * time.Hour).Unix()}

	sessions := map[string]archivedSession{"thread": session}
	if got := describeTaskProtection(owner, sessions, nil, true, now, 24); got != "owner unarchived; stale (16d 0h since activity)" {
		t.Fatalf("old resumable owner: %q", got)
	}

	if got := describeTaskProtection(owner, sessions, nil, true, now, 400); got != "owner unarchived (16d 0h since activity)" {
		t.Fatalf("configured threshold: %q", got)
	}

	live := map[string]codexOwnerObservation{"thread": {runtime: "idle"}}
	if got := describeTaskProtection(owner, sessions, live, true, now, 24); got != "owner idle; stale (16d 0h since activity)" {
		t.Fatalf("idle owner: %q", got)
	}

	if got := describeTaskProtection(owner, nil, nil, true, now, 24); got != "task owner not found" {
		t.Fatalf("unknown owner: %q", got)
	}

	if got := describeTaskProtection(owner, nil, nil, false, now, 24); got != "task activity unknown" {
		t.Fatalf("metadata unavailable: %q", got)
	}

	if got := describeTaskProtection(owner, nil, live, false, now, 24); got != "owner idle; activity age unknown" {
		t.Fatalf("idle runtime without storage: %q", got)
	}

	live["thread"] = codexOwnerObservation{runtime: "idle", archived: true}
	if got := describeTaskProtection(owner, sessions, live, true, now, 24); got != "owner archival state changed; protected" {
		t.Fatalf("conflicting archival data: %q", got)
	}

	future := map[string]archivedSession{"thread": {UpdatedAt: now.Add(time.Minute).Unix()}}
	if got := describeTaskProtection(owner, future, nil, true, now, 0); got != "owner unarchived" {
		t.Fatalf("future timestamp became stale: %q", got)
	}

	live["thread"] = codexOwnerObservation{runtime: "active"}
	if got := describeTaskProtection(owner, nil, live, false, now, 24); got != "task running" {
		t.Fatalf("confirmed active runtime: %q", got)
	}
}
