import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));

test("OneSheet preserves native argv, stdin, JSON output, and exit status", () => {
  const directory = mkdtempSync(join(tmpdir(), "studio-one-sheet-cli-"));
  try {
    const executable = join(directory, "one-sheet");
    const config = join(directory, "config.toml");
    writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = --version ]; then
  printf '%s\\n' 'one-sheet 0.2.0'
elif [ "$1" = analyze ] && [ "$2" = --help ]; then
  printf '%s\\n' 'Usage: one-sheet analyze'
elif [ "$1" = focus ] && [ "$2" = 'saved capture' ] && [ "$3" = --request ] && [ "$4" = - ] && [ "$5" = -- ]; then
  IFS= read -r request
  printf '%s\\n' "$request"
else
  printf '%s\\n' '{"error":{"code":"fixture_failure"}}' >&2
  exit 7
fi
`,
      { mode: 0o755 },
    );
    const invoke = (...args: string[]) =>
      spawnSync(process.execPath, ["--no-install", cli, "one-sheet", ...args], {
        cwd: directory,
        env: { ...process.env, STUDIO_CONFIG: config },
        encoding: "utf8",
        input: '{"seeds":[]}\n',
        timeout: 5_000,
      });

    writeFileSync(config, "");
    const disabled = invoke("style");
    expect(disabled.status).toBe(1);
    expect(disabled.stdout).toBe("");
    expect(disabled.stderr).toContain('"code":"one_sheet_unavailable"');

    writeFileSync(
      config,
      '[integrations.oneSheet]\nenabled = true\nexecutable = "/missing/one-sheet"\n',
    );
    const missing = invoke("style");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("Install /missing/one-sheet");

    writeFileSync(
      config,
      `[integrations.oneSheet]\nenabled = true\nexecutable = ${JSON.stringify(executable)}\n`,
    );
    expect(invoke("--version").stdout).toBe("one-sheet 0.2.0\n");
    expect(invoke("analyze", "--help").stdout).toBe("Usage: one-sheet analyze\n");
    const success = invoke("focus", "saved capture", "--request", "-", "--");
    expect(success.status).toBe(0);
    expect(success.stdout).toBe('{"seeds":[]}\n');
    expect(success.stderr).toBe("");

    const failure = invoke("bad-command");
    expect(failure.status).toBe(7);
    expect(failure.stdout).toBe("");
    expect(failure.stderr).toBe('{"error":{"code":"fixture_failure"}}\n');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
