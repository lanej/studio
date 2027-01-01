import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { StudioConfig } from "../config.ts";
import { run } from "../process.ts";
import { taskSchema, type Task } from "../tasks/contracts.ts";

export class BeadsReader {
  constructor(private readonly settings: NonNullable<StudioConfig["beads"]>) {}

  async verify(): Promise<void> {
    const metadata = z
      .object({ dolt_mode: z.literal("server"), dolt_database: z.string() })
      .loose()
      .parse(
        JSON.parse(await readFile(join(this.settings.workspace, ".beads/metadata.json"), "utf8")),
      );
    if (metadata.dolt_database !== this.settings.database) {
      throw new Error("Configured Beads database does not match workspace metadata");
    }

    const branch = z
      .array(z.object({ branch: z.string() }))
      .parse(await this.call(["sql", "SELECT ACTIVE_BRANCH() AS branch"]));
    if (branch.length !== 1 || branch[0]?.branch !== this.settings.branch) {
      throw new Error("Configured Beads branch does not match the authoritative workspace");
    }
  }

  async list(): Promise<Task[]> {
    await this.verify();
    return z.array(taskSchema).parse(await this.call(["list", "--all", "--limit", "1000"]));
  }

  async show(id: string): Promise<Task> {
    if (id.length === 0 || id.startsWith("-")) {
      throw new Error("An explicit Beads task ID is required");
    }

    await this.verify();
    const tasks = z.array(taskSchema).parse(await this.call(["show", id]));
    if (tasks.length !== 1 || tasks[0]?.id !== id) {
      throw new Error("Beads returned a different task identity");
    }

    return tasks[0];
  }

  private async call(args: string[]): Promise<unknown> {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith("BEADS_") && !key.startsWith("BD_"),
      ),
    );
    env["BD_LAST_TOUCHED_FALLBACK"] = "0";

    return JSON.parse(
      await run(
        this.settings.executable,
        ["-C", this.settings.workspace, "--sandbox", "--readonly", "--json", ...args],
        { cwd: this.settings.workspace, env },
      ),
    );
  }
}
