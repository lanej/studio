import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ExecutionPhase } from "../execution/phase.ts";
import { ExecutionStore, executionSchema } from "../execution/store.ts";
import { initializeUsage, readUsageSnapshot, recordUsage } from "../execution/usage.ts";
import { processStart } from "../process.ts";
import { readRuntimeStatus } from "../execution/status.ts";
import { fixtureProducerSocket } from "./fixtures/producer-socket.ts";
import { producerJsonObject } from "../integrations/producer-api.ts";
import { SchedulerState } from "../generated/producer/execution_pb.ts";

test("usage history groups recorded minutes into rolling hours and ages out idle history", () => {
  using db = new Database(":memory:");
  const minute = 60_000;
  const now = 2_880 * minute + 15_000;
  expect(readUsageSnapshot(db, now)).toEqual({ usage: null, tokenHistory: null });
  initializeUsage(db);
  expect(readUsageSnapshot(db, now)).toEqual({ usage: null, tokenHistory: null });

  recordUsage(db, now - 1_439 * minute, 20, 1);
  recordUsage(db, now - 60 * minute, 30, 2);
  recordUsage(db, now - 59 * minute, 40, 3);
  recordUsage(db, now - 5 * minute, 50, 4);
  recordUsage(db, now - 4 * minute, 60, 5);
  recordUsage(db, now, 70, 6);
  recordUsage(db, now + 1_000, 10, 1);

  const { usage, tokenHistory } = readUsageSnapshot(db, now + 1_000);
  expect(tokenHistory?.minuteBins).toEqual([40, ...Array<number>(53).fill(0), 50, 60, 0, 0, 0, 80]);
  expect(tokenHistory?.hourBins).toEqual([20, ...Array<number>(21).fill(0), 30, 230]);
  expect(usage?.tokensPerMinute).toBe(28);
  expect(usage?.total).toBe(230);
  expect(usage?.output).toBe(19);

  const idle = readUsageSnapshot(db, now + 60 * minute);
  expect(idle.usage).toBeNull();
  expect(idle.tokenHistory?.minuteBins).toEqual(Array<number>(60).fill(0));
  expect(idle.tokenHistory?.hourBins).toEqual([...Array<number>(21).fill(0), 30, 230, 0]);
  expect(readUsageSnapshot(db, now + 1_440 * minute)).toEqual({ usage: null, tokenHistory: null });
});

test("runtime status reports scheduler state and retains details for attempts in the snapshot", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "studio-runtime-status-"));
  const state = join(scratch, "state");
  const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const endpoint = join(scratch, "api.sock");
  const priorState = process.env["STUDIO_STATE_DIR"];
  process.env["STUDIO_STATE_DIR"] = state;
  const stop = await fixtureProducerSocket(endpoint, {
    async getStatus({ includeDashboard }) {
      expect(includeDashboard).toBe(true);

      return {
        scheduler: SchedulerState.STOPPED,
        pendingSubmissions: 2,
        dashboard: producerJsonObject.parse(JSON.parse(JSON.stringify(await readRuntimeStatus()))),
      };
    },
  });
  const status = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, cli, "runtime", "status", ...args], {
      env: { ...process.env, STUDIO_STATE_DIR: state, STUDIO_PRODUCER_SOCKET: endpoint },
      stderr: "pipe",
      stdout: "pipe",
    });
    const stdout = await new Response(child.stdout).text();
    return { exitCode: await child.exited, stdout };
  };

  try {
    const empty = await status();
    expect(empty.exitCode).toBe(0);
    expect(empty.stdout).toContain("No supervisor recorded");
    expect(existsSync(state)).toBe(false);

    const project = crypto.randomUUID();
    const store = new ExecutionStore(state);
    const parked = crypto.randomUUID();
    const worker = crypto.randomUUID();
    const reviewer = crypto.randomUUID();
    const started = await processStart(process.pid);
    try {
      for (const [index, phase] of [
        ExecutionPhase.Parked,
        ExecutionPhase.Complete,
        ExecutionPhase.Running,
        ExecutionPhase.Reviewing,
        ...Array<ExecutionPhase>(7).fill(ExecutionPhase.Running),
      ].entries()) {
        store.saveAttempt(
          executionSchema.parse({
            id:
              index === 0
                ? parked
                : index === 2
                  ? worker
                  : index === 3
                    ? reviewer
                    : crypto.randomUUID(),
            project,
            profile: "work",
            phase,
            ...(index === 2 || index === 3 ? { pid: process.pid, started } : {}),
            sessions: ["/fixture/worker.jsonl"],
            message: "retained blocker ".repeat(100),
          }),
        );
      }
      const now = Date.now();
      store.recordUsage(now - 70 * 60_000, 800, 300);
      store.recordUsage(now - 20 * 60_000, 100, 25);
      store.recordUsage(now - 2 * 60_000, 500, 125);
    } finally {
      store.close();
    }

    const plain = await status();
    expect(plain.exitCode).toBe(0);
    const summary = plain.stdout;
    expect((await status("--summary")).stdout).toBe(summary);
    expect(summary).toContain("2 pending graph submissions");
    expect(summary.split("\n")[3]).toStartWith(`needs-review unclaimed ${parked}`);
    expect(summary).toContain("1 need attention · 9 other unfinished · 1 complete");
    expect(summary).toContain("+2 unfinished (see --json)");
    expect(summary).not.toContain("worker.jsonl");
    expect(summary.length).toBeLessThan(1_700);

    const full = await status("--json");
    expect(full.exitCode).toBe(0);
    expect(JSON.parse(full.stdout)).toMatchObject({
      schedulerState: "stopped",
      pendingSubmissions: 2,
    });
    const parsed = z
      .object({
        supervisor: z.null(),
        allocationOwner: z.null(),
        live: z.literal(false),
        attempts: z.array(executionSchema),
        projects: z.tuple([]),
        activeWorkers: z.array(z.string()),
        activeReviewers: z.array(z.string()),
        tokenHistory: z.object({
          minuteBins: z.array(z.number()).length(60),
          hourBins: z.array(z.number()).length(24),
        }),
        usage: z.object({
          tokensPerMinute: z.number(),
          total: z.number(),
          output: z.number(),
          bins: z.array(z.number()),
        }),
      })
      .parse(JSON.parse(full.stdout));
    expect(parsed.attempts).toHaveLength(11);
    expect(parsed.attempts[0]?.sessions).toEqual(["/fixture/worker.jsonl"]);
    expect(parsed.activeWorkers).toEqual([worker]);
    expect(parsed.activeReviewers).toEqual([reviewer]);
    expect(parsed.tokenHistory.minuteBins.filter((amount) => amount > 0)).toEqual([100, 500]);
    expect(parsed.tokenHistory.hourBins).toEqual([...Array<number>(22).fill(0), 800, 600]);
    expect(parsed.usage).toEqual({
      tokensPerMinute: 100,
      total: 600,
      output: 150,
      bins: [...Array<number>(7).fill(0), 100, 0, 0, 0, 500],
    });
  } finally {
    await stop();
    if (priorState === undefined) {
      delete process.env["STUDIO_STATE_DIR"];
    } else {
      process.env["STUDIO_STATE_DIR"] = priorState;
    }

    rmSync(scratch, { recursive: true, force: true });
  }
});
