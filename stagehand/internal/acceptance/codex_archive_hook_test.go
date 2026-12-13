//go:build integration

//nolint:staticcheck // rationale: Use the same pinned WebSocket dependency as the Codex SDK for the test peer.
package acceptance

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

const (
	busyArchiveOwner = "12345678-1234-1234-1234-123456789001"
	idleArchiveOwner = "12345678-1234-1234-1234-123456789002"
)

type archiveHookRPC struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params struct {
		Archived          bool     `json:"archived"`
		IncludedThreadIDs []string `json:"includedThreadIds"`
	} `json:"params"`
}

func serveArchiveHookRPC(ctx context.Context, conn *websocket.Conn, probes chan<- string) {
	for {
		var request archiveHookRPC
		if err := wsjson.Read(ctx, conn, &request); err != nil {
			return
		}

		var result any

		switch request.Method {
		case "initialize":
			result = map[string]string{"userAgent": "archive-hook-test"}
		case "initialized":
			continue
		case "thread/list":
			data := []map[string]any{}

			for _, owner := range request.Params.IncludedThreadIDs {
				if !request.Params.Archived {
					continue
				}

				status := "notLoaded"
				if owner == busyArchiveOwner {
					status = "active"
				}

				data = append(data, map[string]any{"id": owner, "status": map[string]string{"type": status}})
				probes <- owner
			}

			result = map[string]any{"data": data, "nextCursor": nil}
		default:
			return
		}

		err := wsjson.Write(ctx, conn, map[string]any{"jsonrpc": "2.0", "id": request.ID, "result": result})
		if err != nil {
			return
		}
	}
}

func TestCodexArchiveHookPrunesOnlyIdleExactOwner(t *testing.T) {
	f := newFixture(t)
	lifecycleInit(f)

	//nolint:usetesting // rationale: The default test directory can exceed macOS's Unix socket path limit.
	home, err := os.MkdirTemp("/tmp", "stagehand-codex-")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() {
		if removeErr := os.RemoveAll(home); removeErr != nil {
			t.Error(removeErr)
		}
	})

	f.env["CODEX_HOME"] = home
	f.write(f.env["WORKTREE_CONFIG"], `{"archive_cleanup":{"enabled":true,"grace_period":"0"}}`)
	busy := f.call("create", "--agent", "codex", "--owner-id", busyArchiveOwner)
	idle := f.call("create", "--agent", "codex", "--owner-id", idleArchiveOwner)
	busyPath := lifecycleString(t, busy, "path")
	idlePath := lifecycleString(t, idle, "path")

	database := filepath.Join(home, "state_5.sqlite")
	f.run("sqlite3", database, "CREATE TABLE threads (id TEXT, cwd TEXT, archived INTEGER, archived_at INTEGER, updated_at INTEGER);")

	for owner, path := range map[string]string{busyArchiveOwner: busyPath, idleArchiveOwner: idlePath} {
		f.run("sqlite3", database, "INSERT INTO threads VALUES ("+sqlLiteral(owner)+","+sqlLiteral(path)+",0,0,strftime('%s','now'));")
	}

	socketDir := filepath.Join(home, "app-server-control")
	f.mkdir(socketDir)

	listen := net.ListenConfig{}

	listener, err := listen.Listen(t.Context(), "unix", filepath.Join(socketDir, "app-server-control.sock"))
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	connections := make(chan *websocket.Conn, 16)
	probes := make(chan string, 16)

	server := &http.Server{
		ReadHeaderTimeout: time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, acceptErr := websocket.Accept(w, r, nil)
			if acceptErr != nil {
				return
			}

			defer func() {
				if closeErr := conn.CloseNow(); closeErr != nil && !errors.Is(closeErr, net.ErrClosed) {
					t.Log(closeErr)
				}
			}()

			connections <- conn

			serveArchiveHookRPC(ctx, conn, probes)
		}),
	}

	serverDone := make(chan error, 1)
	go func() { serverDone <- server.Serve(listener) }()

	defer func() {
		cancel()

		if closeErr := server.Close(); closeErr != nil {
			t.Error(closeErr)
		}

		if serveErr := <-serverDone; !errors.Is(serveErr, http.ErrServerClosed) {
			t.Error(serveErr)
		}
	}()

	wrappers := filepath.Join(f.root, "prune-signal")
	f.mkdir(wrappers)
	pidFile := filepath.Join(f.root, "worker-pid")
	f.env["PATH"] = wrappers + string(os.PathListSeparator) + f.env["PATH"]
	f.env["WORKTREE_TEST_ARCHIVE_WORKER"] = pidFile
	// Deliver SIGTERM after Git's task lock has been released and before it removes the checkout.
	lifecycleExecutable(f, filepath.Join(wrappers, "git"), `#!/bin/sh
if [ "$3 $4" = "worktree remove" ]; then
  kill -TERM "$(cat "$WORKTREE_TEST_ARCHIVE_WORKER")" || exit 1
  sleep 0.2
fi
exec `+lifecycleQuote(f.gitBinary)+` "$@"
`)

	//nolint:gosec // rationale: Run the fixture-built binary with a fixed internal hook command.
	worker := exec.CommandContext(ctx, f.binary, "internal-codex-archive-hook")
	worker.Dir = f.repo
	worker.Stderr = os.Stderr

	for key, value := range f.env {
		worker.Env = append(worker.Env, key+"="+value)
	}

	stdout, err := worker.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}

	if err = worker.Start(); err != nil {
		t.Fatal(err)
	}

	f.write(pidFile, strconv.Itoa(worker.Process.Pid))

	defer func() {
		if signalErr := worker.Process.Signal(syscall.SIGTERM); signalErr != nil && !errors.Is(signalErr, os.ErrProcessDone) {
			t.Error(signalErr)
		}

		if waitErr := worker.Wait(); waitErr != nil && !t.Failed() {
			t.Error(waitErr)
		}
	}()

	ready, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || !strings.Contains(ready, "Listening for Codex archive events.") {
		t.Fatalf("hook readiness: %q, %v", ready, err)
	}

	f.run("sqlite3", database, "UPDATE threads SET archived=1, archived_at=strftime('%s','now');")

	var eventStream *websocket.Conn
	select {
	case eventStream = <-connections:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}

	publish := func(owner string) {
		t.Helper()

		event := map[string]any{"jsonrpc": "2.0", "method": "thread/archived", "params": map[string]string{"threadId": owner}}
		if err := wsjson.Write(ctx, eventStream, event); err != nil {
			t.Fatal(err)
		}
	}

	publish(busyArchiveOwner)

	select {
	case owner := <-probes:
		lifecycleCheck(t, owner == busyArchiveOwner, "probe selected the wrong owner: %s", owner)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}

	lifecycleCheck(t, f.exists(idlePath), "a different archived owner was removed without its event")
	publish(idleArchiveOwner)

	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()

	for f.exists(idlePath) {
		select {
		case <-ticker.C:
		case <-ctx.Done():
			t.Fatal("archive event did not remove the idle owner's checkout")
		}
	}

	lifecycleCheck(t, f.exists(busyPath), "prune removed a checkout whose archived owner is still active")
	lifecycleCheck(t, f.exists(filepath.Join(strings.TrimSpace(f.gitAt(busyPath, "rev-parse", "--absolute-git-dir")), "locked")),
		"prune released the active owner's task lock")
}
