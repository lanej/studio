import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ExecutionStore, executionSchema, ExecutionPhase } from "../execution/store.ts";
import { runtimeAttemptGroups } from "../execution/status.ts";
import { processStart } from "../process.ts";
import { acceptanceAmendmentKey, deleteRuntimeBead } from "../execution/status-beads.ts";
import { retryAttempt } from "../execution/cli.ts";
import { fixtureProducerSocket } from "./fixtures/producer-socket.ts";

async function fixture(
  use: (context: {
    store: ExecutionStore;
    attempt: string;
    mode: {
      absent: boolean;
      authorityMissing: boolean;
      refuseDelete: boolean;
      amendmentHeld: boolean;
      writes: number;
    };
    command: (action?: "delete" | "retry") => Promise<{ code: number; error: string }>;
  }) => Promise<void>,
) {
  const directory = mkdtempSync(join(tmpdir(), "studio-delete-"));
  const projectId = crypto.randomUUID();
  const attempt = crypto.randomUUID();
  const bead = {
    id: "fixture-task",
    title: "Retained task",
    status: "in_progress",
    assignee: `pi:${attempt}`,
    revision: "accepted",
    metadata: { "pi.attempt": attempt },
  };
  const mode = {
    absent: false,
    authorityMissing: false,
    refuseDelete: false,
    amendmentHeld: false,
    writes: 0,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const missing = () => Response.json({ code: "not_found" }, { status: 404 });
      if (path === "/v0/beads/context") {
        return mode.authorityMissing
          ? missing()
          : Response.json({
              project_id: projectId,
              backend: "dolt",
              dolt_mode: "server",
              capabilities: ["project.enforce", "issues.get", "issues.create", "issues.update"],
            });
      }

      if (path === "/v0/beads/issues/fixture-task") {
        return mode.absent
          ? missing()
          : Response.json({
              ...bead,
              metadata: {
                ...bead.metadata,
                ...(mode.amendmentHeld ? { [acceptanceAmendmentKey]: { state: "held" } } : {}),
              },
            });
      }

      if (path === "/v0/beads/issues:delete") {
        const body = z
          .object({
            dry_run: z.boolean(),
            force: z.literal(false),
            cascade: z.literal(false),
            expected_version: z.literal("accepted"),
            ids: z.tuple([z.literal("fixture-task")]),
          })
          .parse(await request.json());
        if (body.dry_run) {
          return Response.json({ dry_run: true, deleted: 1 });
        }

        mode.writes++;
        if (mode.refuseDelete) {
          return Response.json({ detail: "A dependent appeared" }, { status: 400 });
        }

        mode.absent = true;
        return Response.json({ dry_run: false, deleted: 1 });
      }

      return Response.json({ detail: "Unexpected fixture operation" }, { status: 500 });
    },
  });
  const state = join(directory, "state");
  const config = join(directory, "config.json");
  const source = { url: server.url.origin, projectId };
  const project = {
    id: projectId,
    root: directory,
    source,
    base: "main",
    beadsWorkspace: directory,
    beadsDatabase: "fixture",
    beadsExecutable: "bd",
    verificationReadPaths: [],
    merge: false,
  };
  const store = new ExecutionStore(state);
  const previousConfig = process.env["STUDIO_CONFIG"];
  const previousState = process.env["STUDIO_STATE_DIR"];
  process.env["STUDIO_CONFIG"] = config;
  process.env["STUDIO_STATE_DIR"] = state;
  const socket = join(directory, "api.sock");
  const stop = await fixtureProducerSocket(socket, {
    async changeTask({ projectId: project, taskId: id }) {
      await deleteRuntimeBead({ project, id });
      return {};
    },
    async retryAttempt({ attemptId }) {
      await retryAttempt(attemptId);
      return {};
    },
  });
  try {
    writeFileSync(
      config,
      JSON.stringify({
        runtime: {
          projects: [
            {
              root: directory,
              source,
              base: "main",
              beadsWorkspace: directory,
              beadsDatabase: "fixture",
              beadsExecutable: "bd",
            },
          ],
        },
      }),
    );
    store.enroll(project);
    store.saveAttempt(
      executionSchema.parse({
        id: attempt,
        project: projectId,
        bead,
        revision: bead.revision,
        phase: ExecutionPhase.Parked,
        launchSettled: true,
        message: "Awaiting operator review",
      }),
    );
    await use({
      store,
      attempt,
      mode,
      async command(action = "delete") {
        const args =
          action === "delete"
            ? ["bead", "delete", projectId, bead.id, "--confirm", bead.id]
            : ["retry", attempt];
        const child = Bun.spawn(
          [
            process.execPath,
            fileURLToPath(new URL("../cli.ts", import.meta.url)),
            "runtime",
            ...args,
          ],
          {
            env: {
              ...process.env,
              STUDIO_CONFIG: config,
              STUDIO_STATE_DIR: state,
              STUDIO_PRODUCER_SOCKET: socket,
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const error = await new Response(child.stderr).text();
        return { code: await child.exited, error };
      },
    });
  } finally {
    await stop();
    if (previousConfig === undefined) {
      delete process.env["STUDIO_CONFIG"];
    } else {
      process.env["STUDIO_CONFIG"] = previousConfig;
    }

    if (previousState === undefined) {
      delete process.env["STUDIO_STATE_DIR"];
    } else {
      process.env["STUDIO_STATE_DIR"] = previousState;
    }

    store.close();
    await server.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
}

test("a definitive delete refusal clears intent without releasing the claim or retiring work", async () => {
  await fixture(async ({ store, attempt, mode, command }) => {
    mode.refuseDelete = true;
    const refused = await command();
    expect(refused.code).toBe(1);
    expect(refused.error).toContain("A dependent appeared");
    expect(mode.writes).toBe(1);
    expect(store.attempt(attempt).beadDeletionPending).toBeUndefined();
    expect(store.attempt(attempt).phase).toBe(ExecutionPhase.Parked);
    mode.refuseDelete = false;
    expect((await command()).code).toBe(0);
    expect(store.attempt(attempt).phase).toBe(ExecutionPhase.Retired);
    const groups = runtimeAttemptGroups(store.attempts());
    expect(groups.retired).toHaveLength(1);
    expect(groups.completed).toHaveLength(0);
    expect(groups.inProgress).toHaveLength(0);
  });
});

test("missing authority is not evidence of a deleted bead; exact bead absence reconciles pending intent", async () => {
  await fixture(async ({ store, attempt, mode, command }) => {
    store.change(attempt, (row) => {
      row.beadDeletionPending = true;
    });
    const retry = await command("retry");
    expect(retry.code).toBe(1);
    expect(retry.error).toContain("pending bead deletion");
    mode.authorityMissing = true;
    expect((await command()).code).toBe(1);
    expect(store.attempt(attempt).phase).toBe(ExecutionPhase.Parked);
    expect(store.attempt(attempt).beadDeletionPending).toBe(true);
    mode.authorityMissing = false;
    mode.absent = true;
    expect((await command()).code).toBe(0);
    expect(store.attempt(attempt).phase).toBe(ExecutionPhase.Retired);
    expect(mode.writes).toBe(0);
  });
});

test("a live deletion owner prevents overlapping destructive requests", async () => {
  await fixture(async ({ store, attempt, mode, command }) => {
    const started = await processStart(process.pid);
    store.change(attempt, (row) => {
      row.beadDeletionPending = true;
      row.beadDeletionOwner = { id: crypto.randomUUID(), pid: process.pid, started };
    });
    const refused = await command();
    expect(refused.code).toBe(1);
    expect(refused.error).toContain("prior bead deletion is still live");
    expect(store.attempt(attempt).beadDeletionPending).toBe(true);
    expect(mode.writes).toBe(0);
  });
});

test("an amendment hold still forbids deletion of a settled claim", async () => {
  await fixture(async ({ store, attempt, mode, command }) => {
    mode.amendmentHeld = true;
    const refused = await command();
    expect(refused.code).toBe(1);
    expect(refused.error).toContain("held for an amendment");
    expect(store.attempt(attempt).beadDeletionPending).toBeUndefined();
    expect(store.attempt(attempt).phase).toBe(ExecutionPhase.Parked);
    expect(mode.writes).toBe(0);
  });
});
