import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { AgentRole, configSchema } from "../config.ts";
import { type Attempt, State } from "../delegation/contracts.ts";
import { allocationAuthority, observeAllocation } from "../delegation/worktree.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));

test("archive rejects release-only managers before any archival effects", () => {
  const directory = mkdtempSync(join(tmpdir(), "stagehand-version-"));
  try {
    const executable = join(directory, "stagehand");
    const config = join(directory, "config.toml");
    const calls = join(directory, "calls");
    writeFileSync(
      config,
      `[integrations.worktrees]\nenabled = true\nexecutable = ${JSON.stringify(executable)}\n`,
    );
    for (const version of ["0.2.0", "0.3.0"]) {
      writeFileSync(calls, "");
      writeFileSync(
        executable,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nprintf '%s\\n' 'stagehand ${version}'\n`,
        { mode: 0o755 },
      );
      const result = spawnSync(process.execPath, ["--no-install", cli, "archive", "example"], {
        cwd: directory,
        env: { ...process.env, STUDIO_CONFIG: config },
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(result.status).toBe(1);
      expect(readFileSync(calls, "utf8")).toBe("--version\n");
      if (version === "0.2.0") {
        expect(result.stderr).toContain("Archiving requires Stagehand 0.3.0");
      } else {
        expect(result.stderr).toContain("integrations.publisher.enabled");
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("worktree integration selects Stagehand and preserves an explicit executable path", () => {
  expect(configSchema.parse({}).integrations.worktrees.executable).toBe("stagehand");
  const withExecutable = (executable: string) =>
    configSchema.parse({ integrations: { worktrees: { executable } } });
  expect(withExecutable("worktree").integrations.worktrees.executable).toBe("stagehand");
  expect(withExecutable("/opt/custom/stagehand").integrations.worktrees.executable).toBe(
    "/opt/custom/stagehand",
  );
});

test("saved delegation recovers through the managed Stagehand rename", async () => {
  const prefix = mkdtempSync(join(tmpdir(), "stagehand-authority-"));
  const originalPrefix = process.env["STUDIO_PREFIX"];
  process.env["STUDIO_PREFIX"] = prefix;
  try {
    const bin = join(prefix, "bin");
    mkdirSync(bin);
    const stagehand = join(bin, "stagehand");
    const id = randomUUID();
    const status = JSON.stringify({
      schema_version: 1,
      command: "status",
      result: { owner_id: id, complete: true, tasks: [] },
    });
    writeFileSync(stagehand, `#!/bin/sh\nprintf '%s\\n' '${status}'\n`, { mode: 0o755 });
    const authority = allocationAuthority(join(bin, "worktree"), prefix);
    const attempt: Attempt = {
      id,
      parent: "lead",
      role: AgentRole.Explorer,
      repository: prefix,
      source: "source",
      model: "fixture",
      reasoning: "off",
      state: State.Uncertain,
      allocationAuthority: authority,
    };
    assert.equal(await observeAllocation(attempt, stagehand), undefined);
    await assert.rejects(
      observeAllocation(attempt, join(prefix, "other", "stagehand")),
      /changed since allocation/u,
    );
    await assert.rejects(
      observeAllocation(
        {
          ...attempt,
          allocationAuthority: { ...authority, stateDirectory: join(prefix, "other-state") },
        },
        stagehand,
      ),
      /changed since allocation/u,
    );
  } finally {
    if (originalPrefix === undefined) {
      delete process.env["STUDIO_PREFIX"];
    } else {
      process.env["STUDIO_PREFIX"] = originalPrefix;
    }

    rmSync(prefix, { recursive: true, force: true });
  }
});
