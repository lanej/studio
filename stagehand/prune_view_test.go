package main

import (
	"strings"
	"testing"
)

func TestPruneEventStream(t *testing.T) {
	var events []pruneEvent

	err := readPruneEvents(strings.NewReader("pending\x00a\nb\x00repo\x00metadata\x00a\nb\x00repo\x001d\x00"), func(event pruneEvent) {
		events = append(events, event)
	})
	if err != nil || len(events) != 2 || events[0].fields[0] != "a\nb" {
		t.Fatalf("events = %#v, error = %v", events, err)
	}

	if err := readPruneEvents(strings.NewReader("pending\x00a\x00"), func(pruneEvent) {}); err == nil {
		t.Fatal("partial record accepted")
	}
}

func TestPruneViewRetainsRows(t *testing.T) {
	view := newPruneView(pruneOptions{force: true}, 120, 40, true)
	for _, event := range []pruneEvent{
		{"pending", []string{"slow", "repo"}},
		{"pending", []string{"fast", "repo"}},
		{"metadata", []string{"fast", "repo", "1d"}},
	} {
		view.Update(event)
	}

	if output := view.render(); !strings.Contains(output, "metadata ready") || !strings.Contains(output, "pending") {
		t.Fatal(output)
	}

	view.Update(pruneEvent{"row", []string{"fast", "repo", "main", "force-remove", "owner not found", "1d", "12 MiB", "-", "session", "-", "force-remove", "12288"}})
	view.Update(pruneEvent{"row", []string{"slow", "repo", "main", "skip", "retained", "-", "-", "-", "-", "-", "skip", ""}})
	view.Update(pruneEvent{"summary", []string{"1", "2", "1", "12288", "0", "0"}})
	view.Update(pruneFinished{})

	output := view.render()
	if len(view.order) != 2 || !strings.Contains(output, "Complete") || !strings.Contains(output, "Worktrees checked: 2") || strings.Index(output, "slow") > strings.Index(output, "fast") {
		t.Fatal(output)
	}

	if strings.Count(output, "Stagehand / prune") != 1 || !strings.Contains(output, "owner not found") {
		t.Fatal(output)
	}
}

func TestPruneViewLongPathsKeepBothDecisionsVisible(t *testing.T) {
	view := newPruneView(pruneOptions{}, 120, 30, true)
	repo := "/tmp/" + strings.Repeat("long-fixture-directory", 4)
	slow, fast := repo+"/slow-checkout", repo+"/fast-checkout"

	view.Update(pruneEvent{"pending", []string{slow, repo}})
	view.Update(pruneEvent{"pending", []string{fast, repo}})
	view.Update(pruneEvent{"metadata", []string{fast, repo, "1d"}})

	output := view.render()
	if !strings.Contains(output, "slow-checkout") || !strings.Contains(output, "fast-checkout") || !strings.Contains(output, "metadata ready") || !strings.Contains(output, "pending") {
		t.Fatal(output)
	}

	if strings.Count(output, "\n") >= 30 {
		t.Fatal(output)
	}
}

func TestPruneViewApplyReceipt(t *testing.T) {
	view := newPruneView(pruneOptions{apply: true}, 120, 30, true)
	view.Update(pruneEvent{"row", []string{"removed", "repo", "main", "remove", "merged", "1d", "1 MiB", "-", "-", "-", "remove", "1024"}})
	view.Update(pruneEvent{"row", []string{"retained", "repo", "main", "remove", "merged", "1d", "1 MiB", "-", "-", "-", "remove", "1024"}})
	view.Update(pruneEvent{"row", []string{"removed", "other-repo", "main", "remove-registration", "missing checkout", "-", "0 B", "-", "-", "-", "remove-registration", "0"}})
	view.Update(pruneEvent{"removed", []string{"removed", "repo"}})
	view.Update(pruneApplied{[]string{"removed"}})
	view.Update(pruneFinished{})

	if view.rows[pruneKey{"removed", "repo"}].status != "removed" || view.rows[pruneKey{"retained", "repo"}].status != "retained" || view.rows[pruneKey{"removed", "other-repo"}].status != "retained" {
		t.Fatal(view.render())
	}
}
