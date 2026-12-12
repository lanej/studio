import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const launcher = fileURLToPath(new URL("../scripts/producer", import.meta.url));

test("the detached supervisor uses the caller's relative config and state directories", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "producer-start-"));
  await writeFile(
    join(cwd, "settings.toml"),
    "[runtime]\nenabled = true\npollMs = 1000\n[integrations.zellij]\nenabled = false\n",
  );
  const env = { ...process.env, STUDIO_CONFIG: "./settings.toml", STUDIO_STATE_DIR: "./state" };
  const run = (...args: string[]) => {
    const result = Bun.spawnSync([launcher, ...args], { cwd, env, timeout: 4_000 });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    return result.stdout.toString();
  };
  const live = () => z.object({ live: z.boolean() }).parse(JSON.parse(run("status", "--json"))).live;
  let requested = false;
  let apiStarted = false;
  try {
    run("api", "start");
    apiStarted = true;
    run("start");
    requested = true;
    const deadline = Date.now() + 4_000;
    while (!live() && Date.now() < deadline) await Bun.sleep(50);
    assert.equal(live(), true, await readFile(join(cwd, "state/runtime.log"), "utf8"));
  } finally {
    try {
      if (requested) {
        run("stop");
        const deadline = Date.now() + 4_000;
        while (live() && Date.now() < deadline) await Bun.sleep(50);
        assert.equal(live(), false, `Disposable supervisor still running at ${cwd}`);
      }
    } finally {
      const stopped = !requested || !live();
      if (apiStarted) run("api", "stop");
      if (stopped) await rm(cwd, { recursive: true, force: true });
    }
  }
}, 12_000);
