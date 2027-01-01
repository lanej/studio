import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Execution, ExecutionStore } from "./store.ts";
import { ExecutionPhase } from "./phase.ts";
import { processMatchesStart } from "../process.ts";

export const attendanceSchema = z.enum(["unattended", "attended"]);

export type Attendance = z.infer<typeof attendanceSchema>;

const recordingSchema = z.object({
  token: z.uuid(),
  state: z.enum(["recording", "finished", "failed"]),
  worker: z.string().nullable(),
  error: z.string().nullable(),
});

export type Recording = z.infer<typeof recordingSchema>;

const presentationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("message"), id: z.uuid() }),
  z.object({ kind: z.literal("call"), id: z.string(), name: z.string(), args: z.json() }),
  z.object({
    kind: z.literal("result"),
    id: z.string(),
    content: z.string(),
    verbatimRead: z.literal(true).optional(),
    isError: z.boolean(),
    details: z.json().optional(),
  }),
]);
const eventSchema = z.object({
  sequence: z.number(),
  role: z.enum(["runtime", "worker", "review"]),
  kind: z.enum(["status", "text", "call", "result", "guidance"]),
  text: z.string(),
  presentation: presentationSchema.optional(),
});

export type ObservationRole = z.infer<typeof eventSchema>["role"];

export type ObservationEvent = Omit<z.infer<typeof eventSchema>, "sequence">;

const guidanceSchema = z.object({
  id: z.uuid(),
  text: z.string(),
  state: z.enum(["queued", "sending", "sent", "accepted", "expired", "unconfirmed"]),
});

export type Guidance = z.infer<typeof guidanceSchema>;

export type AttemptBinding = Pick<Execution, "id"> & { token: string };

export class RuntimeObservation {
  constructor(private readonly db: Database) {}

  initialize(): void {
    this.db.run(`CREATE TABLE IF NOT EXISTS runtime_recording (
        attempt TEXT NOT NULL, token TEXT PRIMARY KEY, state TEXT NOT NULL, worker TEXT, error TEXT
      )`);
    this.db.run(
      "CREATE INDEX IF NOT EXISTS runtime_recording_attempt ON runtime_recording (attempt)",
    );
    this.db.run(`CREATE TABLE IF NOT EXISTS runtime_output (
        sequence INTEGER PRIMARY KEY, attempt TEXT NOT NULL, token TEXT NOT NULL,
        role TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, presentation TEXT
      )`);
    if (!this.hasPresentationColumn()) {
      this.db
        .transaction(() => {
          if (!this.hasPresentationColumn()) {
            this.db.run("ALTER TABLE runtime_output ADD COLUMN presentation TEXT");
          }
        })
        .immediate();
    }

    this.db.run(
      "CREATE INDEX IF NOT EXISTS runtime_output_attempt ON runtime_output (attempt,sequence)",
    );
    this.db.run(`CREATE TABLE IF NOT EXISTS runtime_guidance (
        id TEXT PRIMARY KEY, attempt TEXT NOT NULL, token TEXT NOT NULL, worker TEXT NOT NULL,
        text TEXT NOT NULL, state TEXT NOT NULL
      )`);
    this.db.run(
      "CREATE INDEX IF NOT EXISTS runtime_guidance_worker ON runtime_guidance (token,worker,state)",
    );
  }

  private available(): boolean {
    return (
      this.db.query("SELECT 1 FROM sqlite_master WHERE name='runtime_recording'").get() !== null
    );
  }

  private hasPresentationColumn(): boolean {
    return (
      this.db
        .query("SELECT 1 FROM pragma_table_info('runtime_output') WHERE name='presentation'")
        .get() !== null
    );
  }

  start(binding: AttemptBinding): void {
    this.db
      .query("INSERT INTO runtime_recording (attempt,token,state) VALUES (?,?,'recording')")
      .run(binding.id, binding.token);
  }

  recording(binding: AttemptBinding): Recording | undefined {
    if (!this.available()) {
      return undefined;
    }

    const row = this.db
      .query("SELECT token,state,worker,error FROM runtime_recording WHERE attempt=? AND token=?")
      .get(binding.id, binding.token);
    return row === null ? undefined : recordingSchema.parse(row);
  }

  launches(id: string): string[] {
    if (!this.available()) {
      return [];
    }

    const rows = this.db
      .query("SELECT token FROM runtime_recording WHERE attempt=? ORDER BY rowid DESC")
      .all(id);

    return z
      .array(z.object({ token: z.uuid() }))
      .parse(rows)
      .map(({ token }) => token);
  }

  append(binding: AttemptBinding, event: ObservationEvent): void {
    this.db
      .query(
        "INSERT INTO runtime_output (attempt,token,role,kind,text,presentation) VALUES (?,?,?,?,?,?)",
      )
      .run(
        binding.id,
        binding.token,
        event.role,
        event.kind,
        event.text,
        event.presentation ? JSON.stringify(event.presentation) : null,
      );
  }

  output(
    binding: AttemptBinding,
    before: number | undefined,
    limit = 250,
  ): z.infer<typeof eventSchema>[] {
    if (!this.available()) {
      return [];
    }

    const column = this.hasPresentationColumn() ? "presentation" : "NULL AS presentation";
    const rows = this.db
      .query<
        { presentation: string | null },
        [string, string, number, number]
      >(`SELECT sequence,role,kind,text,${column} FROM runtime_output WHERE attempt=? AND token=? AND sequence<? ORDER BY sequence DESC LIMIT ?`)
      .all(binding.id, binding.token, before ?? Number.MAX_SAFE_INTEGER, limit);

    return rows.reverse().map(({ presentation, ...event }) =>
      eventSchema.parse({
        ...event,
        ...(presentation === null ? {} : { presentation: JSON.parse(presentation) as unknown }),
      }),
    );
  }

  guidance(binding: AttemptBinding, worker: string | null): Guidance[] {
    if (!this.available()) {
      return [];
    }

    return z.array(guidanceSchema).parse(
      this.db
        .query(
          `SELECT id,text,CASE
        WHEN (worker IS NOT ? AND state='queued') THEN 'expired'
        WHEN (worker IS NOT ? AND state IN ('sending','sent')) THEN 'unconfirmed'
        ELSE state END AS state
        FROM runtime_guidance WHERE attempt=? AND token=? ORDER BY rowid DESC LIMIT 12`,
        )
        .all(worker, worker, binding.id, binding.token),
    );
  }

  openWorker(binding: AttemptBinding, worker: string): void {
    this.db
      .query("UPDATE runtime_recording SET worker=? WHERE token=? AND state='recording'")
      .run(worker, binding.token);
  }

  closeWorker(binding: AttemptBinding, worker: string): void {
    this.db
      .query("UPDATE runtime_recording SET worker=NULL WHERE token=? AND worker=?")
      .run(binding.token, worker);
    this.expire(binding, worker);
  }

  finish(binding: AttemptBinding, problem?: string): void {
    this.db
      .query("UPDATE runtime_recording SET state=?,error=?,worker=NULL WHERE token=?")
      .run(problem === undefined ? "finished" : "failed", problem ?? null, binding.token);
    this.expire(binding, null);
  }

  private expire(binding: AttemptBinding, worker: string | null): void {
    this.db
      .query(
        `UPDATE runtime_guidance SET state=CASE WHEN state='queued' THEN 'expired' ELSE 'unconfirmed' END
      WHERE token=? AND (? IS NULL OR worker=?) AND state IN ('queued','sending','sent')`,
      )
      .run(binding.token, worker, worker);
  }

  enqueue(binding: AttemptBinding, worker: string, text: string): string {
    const pending = this.db
      .query(
        "SELECT 1 FROM runtime_guidance WHERE token=? AND worker=? AND state IN ('queued','sending','sent') LIMIT 1",
      )
      .get(binding.token, worker);
    if (pending !== null) {
      throw new Error("The preceding guidance is still queued");
    }

    const id = randomUUID();
    this.db
      .query("INSERT INTO runtime_guidance VALUES (?,?,?,?,?,'queued')")
      .run(id, binding.id, binding.token, worker, text);
    return id;
  }

  take(binding: AttemptBinding, worker: string): Guidance | undefined {
    const row = this.db
      .query(
        `UPDATE runtime_guidance SET state='sending' WHERE id=(
      SELECT id FROM runtime_guidance WHERE token=? AND worker=? AND state='queued' ORDER BY rowid LIMIT 1
    ) RETURNING id,text,state`,
      )
      .get(binding.token, worker);
    return row === null ? undefined : guidanceSchema.parse(row);
  }

  sent(id: string): void {
    this.db
      .query("UPDATE runtime_guidance SET state='sent' WHERE id=? AND state='sending'")
      .run(id);
  }

  stopDelivery(id: string, uncertain: boolean): void {
    this.db
      .query("UPDATE runtime_guidance SET state=? WHERE id=? AND state='sending'")
      .run(uncertain ? "unconfirmed" : "expired", id);
  }

  accept(binding: AttemptBinding, worker: string, id: string): Guidance | undefined {
    const row = this.db
      .query(
        `UPDATE runtime_guidance SET state='accepted'
      WHERE id=? AND token=? AND worker=? AND state IN ('sending','sent','unconfirmed') RETURNING id,text,state`,
      )
      .get(id, binding.token, worker);
    return row === null ? undefined : guidanceSchema.parse(row);
  }
}

export async function changeObservation(
  store: ExecutionStore,
  binding: AttemptBinding,
  request: { attendance: Attendance } | { text: string; worker: string },
): Promise<void> {
  const seen = store.attempt(binding.id);
  if (
    seen.pid === undefined ||
    seen.started === undefined ||
    !(await processMatchesStart(seen.pid, seen.started))
  ) {
    throw new Error("This attempt has no live control host");
  }

  store.transaction(() => {
    const current = store.attempt(binding.id);
    const recording = store.observation.recording(binding);
    if (
      current.launchToken !== binding.token ||
      current.pid !== seen.pid ||
      current.started !== seen.started ||
      current.launchSettled ||
      recording?.state !== "recording" ||
      ![ExecutionPhase.Running, ExecutionPhase.Reviewing].includes(current.phase)
    ) {
      throw new Error("This attempt changed or its live recording is unavailable");
    }

    if ("attendance" in request) {
      current.attendance = attendanceSchema.parse(request.attendance);
      store.saveAttempt(current);
      store.observation.append(binding, {
        role: "runtime",
        kind: "status",
        text: `Attendance set to ${request.attendance}`,
      });
    } else {
      if (current.attendance !== "attended") {
        throw new Error("Switch the worker to Attended before sending guidance");
      }

      if (current.phase !== ExecutionPhase.Running || recording.worker !== request.worker) {
        throw new Error("The displayed worker session has ended or changed");
      }

      const text = z.string().trim().min(1).max(4000).parse(request.text);
      store.observation.enqueue(binding, request.worker, text);
    }
  });
}
