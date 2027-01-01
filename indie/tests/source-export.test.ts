import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));

await test("manifest-only source exports preserve extension modules and the installed editor runtime", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "studio-source-export-"));
  try {
    // Start from the checked-in snapshot boundary. Exporting from Git first
    // would regenerate its manifest and conceal a missing required module.
    const snapshot = join(temporary, "snapshot");
    const names = z
      .array(z.string())
      .parse(JSON.parse(await readFile(join(root, "source-files.json"), "utf8")));
    for (const name of names) {
      const target = join(snapshot, name);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(root, name), target);
    }
    const guard = join(temporary, "guard");
    await mkdir(guard);
    await mkdir(join(snapshot, ".socrates"));
    await writeFile(join(snapshot, ".socrates/private.json"), '{"fixture":true}\n');
    await writeFile(
      join(snapshot, "source-files.json"),
      JSON.stringify([...names, ".socrates/private.json"]),
    );
    const git = join(guard, "git");
    const gitProbe = join(temporary, "git-probed");
    await writeFile(
      git,
      '#!/bin/sh\nprintf "unavailable\\n" >> "$STUDIO_EXPORT_GIT_PROBE"\nexit 1\n',
    );
    await chmod(git, 0o755);
    const env = {
      ...process.env,
      PATH: `${guard}:${process.env["PATH"] ?? ""}`,
      STUDIO_EXPORT_GIT_PROBE: gitProbe,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    };
    const artifact = join(temporary, "export");
    await execute(
      process.execPath,
      ["--no-env-file", join(snapshot, "scripts/export.ts"), artifact],
      {
        env,
        timeout: 15_000,
      },
    );
    assert.match(
      await readFile(gitProbe, "utf8"),
      /unavailable/u,
      "the real source selector used its no-Git fallback",
    );
    await assert.rejects(stat(join(artifact, ".socrates")), { code: "ENOENT" });
    assert.deepEqual(
      await readFile(join(artifact, "lead/extensions/history-keybindings.ts")),
      await readFile(join(root, "lead/extensions/history-keybindings.ts")),
    );
    assert.equal(
      (await stat(join(artifact, "scripts/indie"))).mode & 0o777,
      (await stat(join(root, "scripts/indie"))).mode & 0o777,
    );
    const outside = join(temporary, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "private.txt"), "outside the source package");
    await symlink(outside, join(snapshot, "linked"));
    const badExport = join(temporary, "bad-export");
    for (const [name, failure] of [
      ["linked/private.txt", /Refusing source symlink/u],
      ["../outside/private.txt", /Invalid source path/u],
      ["missing.txt", /Missing declared source/u],
    ] as const) {
      await writeFile(join(snapshot, "source-files.json"), JSON.stringify([...names, name]));
      await assert.rejects(
        execute(
          process.execPath,
          ["--no-env-file", join(snapshot, "scripts/export.ts"), badExport],
          {
            env,
            timeout: 15_000,
          },
        ),
        failure,
      );
    }
    for (const resource of [
      "package.json",
      "bun.lock",
      "justfile",
      "docs/architecture.md",
      "lead/extensions/managed.ts",
      "lead/extensions/socrates.ts",
      "planning/plan.ts",
      "execution/handoff-model.ts",
      "worker/extensions/assignment-input.ts",
      "worker/extensions/submission.ts",
      "tasks/source.ts",
      "documents/editor.ts",
      "documents/provider.ts",
      "documents/workspace.ts",
    ]) {
      assert.deepEqual(
        await readFile(join(artifact, resource)),
        await readFile(join(root, resource)),
      );
    }
    // Resolve the daily and managed extension graphs before installing or loading them.
    await execute(
      process.execPath,
      [
        "build",
        join(artifact, "extension.ts"),
        join(artifact, "worker-extension.ts"),
        "--target=bun",
        "--packages=external",
        "--outdir",
        join(temporary, "build"),
      ],
      { env, timeout: 15_000 },
    );
    // Reuse installed dependencies to exercise their public resource exports
    // from the source artifact without a network install.
    await symlink(join(root, "node_modules"), join(artifact, "node_modules"));
    const report = z
      .object({ available: z.literal(true), paths: z.array(z.string()) })
      .parse(
        JSON.parse(
          (
            await execute(
              process.execPath,
              [
                "--no-env-file",
                "-e",
                'import { inspectPackageResources } from "./package-resources.ts"; console.log(JSON.stringify(await inspectPackageResources()));',
              ],
              { cwd: artifact, env, timeout: 15_000 },
            )
          ).stdout,
        ),
      );
    assert.ok(
      (await Promise.all(report.paths.map((path) => realpath(path)))).includes(
        await realpath(fileURLToPath(import.meta.resolve("@lanej/copydesk/neovim"))),
      ),
      "the exported Studio resource check resolves the installed editor package's public runtime",
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
