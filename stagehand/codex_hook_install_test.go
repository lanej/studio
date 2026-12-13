package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestCodexHookInstallPreservesExistingJob(t *testing.T) {
	root := t.TempDir()
	destination := filepath.Join(root, codexHookLabel+".plist")
	service := codexHookService{
		Label:       codexHookLabel,
		Home:        root,
		Executable:  filepath.Join(root, "stagehand & worktree"),
		Environment: map[string]string{"PATH": "/local/bin:/usr/bin"},
	}

	var plist bytes.Buffer
	if err := codexHookPlist.Execute(&plist, service); err != nil {
		t.Fatal(err)
	}

	if !bytes.Contains(plist.Bytes(), []byte("stagehand &amp; worktree")) || !bytes.Contains(plist.Bytes(), []byte("internal-codex-archive-hook")) {
		t.Fatalf("launcher does not contain the escaped hook command: %s", &plist)
	}

	if err := installCodexHookFile(destination, plist.Bytes()); err != nil {
		t.Fatal(err)
	}

	if err := installCodexHookFile(destination, plist.Bytes()); err != nil {
		t.Fatalf("reinstall the same hook: %v", err)
	}

	if err := installCodexHookFile(destination, []byte("different job")); err == nil {
		t.Fatal("expected another job definition to be rejected")
	}

	//nolint:gosec // rationale: Inspect the exact test-owned destination.
	actual, err := os.ReadFile(destination)
	if err != nil {
		t.Fatal(err)
	}

	if !bytes.Equal(actual, plist.Bytes()) {
		t.Fatal("install changed the saved job after rejecting a collision")
	}
}
