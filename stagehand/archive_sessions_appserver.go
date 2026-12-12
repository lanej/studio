package main

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"time"

	codex "github.com/zealbase/codex-app-server-go"
)

type codexOwnerObservation struct {
	archived bool
	runtime  string
}

type codexOwnerObserver interface {
	// A nil map without an error means that no local App Server socket was available.
	Observe(context.Context, []string) (map[string]codexOwnerObservation, error)
}

type codexAppServerOwnerObserver struct{}

var codexThreadID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func (codexAppServerOwnerObserver) Observe(ctx context.Context, owners []string) (_ map[string]codexOwnerObservation, resultErr error) {
	ids := slices.DeleteFunc(slices.Clone(owners), func(id string) bool { return !codexThreadID.MatchString(id) })
	if len(ids) == 0 {
		return nil, nil
	}

	slices.Sort(ids)
	ids = slices.Compact(ids)

	socket, err := codexAppServerSocket()
	if err != nil || socket == "" {
		return nil, err
	}

	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()

	client, err := codex.New(codex.WithUnixSocketWSTransport(ctx, socket))
	if err != nil {
		return nil, fmt.Errorf("connect to Codex App Server: %w", err)
	}

	defer func() { resultErr = errors.Join(resultErr, client.Close()) }()

	ownersByID := make(map[string]codexOwnerObservation, len(ids))
	for ids := range slices.Chunk(ids, 50) {
		for _, archived := range []bool{true, false} {
			page, err := appServerOwners(ctx, client, ids, archived)
			if err != nil {
				return nil, err
			}
			// If an owner was reopened between the two requests, keep the newer state.
			maps.Copy(ownersByID, page)
		}
	}

	return ownersByID, nil
}

func codexAppServerSocket() (string, error) {
	root := os.Getenv("CODEX_HOME")
	if root == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}

		root = filepath.Join(home, ".codex")
	}

	path := filepath.Join(root, "app-server-control", "app-server-control.sock")

	//nolint:gosec // rationale: Read the socket type at the local user-selected Codex home.
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}

	if err != nil {
		return "", fmt.Errorf("inspect Codex App Server socket: %w", err)
	}

	if info.Mode().Type() != os.ModeSocket {
		return "", errors.New("expected a Unix socket at the Codex App Server control path")
	}

	return path, nil
}

// The SDK's typed thread/list predates includedThreadIds and the data/nextCursor response.
func appServerOwners(ctx context.Context, client *codex.Client, ids []string, archived bool) (map[string]codexOwnerObservation, error) {
	var page struct {
		Data *[]struct {
			ID     string `json:"id"`
			Status struct {
				Type string `json:"type"`
			} `json:"status"`
		} `json:"data"`
		NextCursor *string `json:"nextCursor"`
	}

	params := map[string]any{
		"archived":          archived,
		"includedThreadIds": ids,
		"limit":             len(ids) + 1,
		"modelProviders":    []string{},
		"sourceKinds": []string{
			"cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview",
			"subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown",
		},
	}
	if err := client.Call(ctx, "thread/list", params, &page); err != nil {
		return nil, fmt.Errorf("read Codex App Server owner threads: %w", err)
	}

	if page.Data == nil || page.NextCursor != nil {
		return nil, errors.New("incomplete Codex App Server owner thread response")
	}

	observed := make(map[string]codexOwnerObservation, len(*page.Data))
	for _, thread := range *page.Data {
		if _, duplicate := observed[thread.ID]; duplicate || !slices.Contains(ids, thread.ID) || thread.Status.Type == "" {
			return nil, errors.New("invalid Codex App Server owner thread response")
		}

		observed[thread.ID] = codexOwnerObservation{archived: archived, runtime: thread.Status.Type}
	}

	return observed, nil
}

func (p *policy) observeCodexOwners(owners []string) (map[string]codexOwnerObservation, error) {
	if p.codexOwners == nil {
		return nil, nil
	}

	return p.codexOwners.Observe(p.ctx, owners)
}

func (p *policy) appServerConfirmsArchive(owner string, requireLive bool) (bool, error) {
	observed, err := p.observeCodexOwners([]string{owner})
	if err != nil {
		return false, err
	}

	if observed == nil {
		return !requireLive, nil
	}

	thread := observed[owner]

	return thread.archived && (thread.runtime == "notLoaded" || thread.runtime == "idle"), nil
}
