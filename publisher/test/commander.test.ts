import { test, expect } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { commandTree, CommanderError } from "../src/cli/command-tree.js";
import { parseCommand } from "../src/cli/arguments.js";

test("Commander provides nested help and rejects invalid input before invoking a capability", async () => {
  let calls = 0,
    output = "";
  const program = commandTree(
    {},
    () => {
      calls++;
    },
    {
      writeOut: (value) => {
        output += value;
      },
      writeErr: () => {},
    },
  );
  try {
    await program.parseAsync(["messages", "ack", "--help"], { from: "user" });
  } catch (error) {
    expect(error).toBeInstanceOf(CommanderError);
  }
  expect(output).toContain("messages ack");
  expect(output).toContain("<id>");
  expect(calls).toBe(0);
  for (const args of [
    ["pr", "track"],
    ["messages", "ack"],
    ["pr", "show", "id", "--model", "bad"],
    ["activity", "list", "--after", "-1"],
    ["pr", "auto-merge", "id", "--on", "--off"],
  ]) {
    expect(() => parseCommand(args, {})).toThrow();
  }
  expect(parseCommand(["messages", "ack", "12345678"], { CODEX_THREAD_ID: "thread" }).positionals).toEqual([
    "ack",
    "12345678",
  ]);
  expect(parseCommand(["history", "policy", "owner/repo", "--policy-version", "2"], {}).values["policy-version"]).toBe(
    "2",
  );
});

test("Publisher discovers skill workflows and review help offline", () => {
  const scratch = mkdtempSync(join(tmpdir(), "publisher-skill-"));
  const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const cli = (...args: string[]) => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        entry,
        "--state",
        join(scratch, "missing-state"),
        "--cwd",
        join(scratch, "missing-repo"),
        ...args,
      ],
      { cwd: scratch, env: { OCTO_MANAGER_AGENT: "1" } },
    );
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  try {
    expect(cli("--help")).toMatchObject({ code: 0, stdout: expect.stringContaining("skill [options]") });
    expect(cli("skill")).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("publisher skill --topic review"),
      stderr: "",
    });
    expect(cli("skill", "--topic", "review")).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("--assessment assessment.json --body-file description.md"),
      stderr: "",
    });
    expect(cli("skill", "--help")).toMatchObject({ code: 0, stdout: expect.stringContaining('"publication"') });
    expect(cli("skill", "--topic", "../review")).toMatchObject({
      code: 1,
      stdout: "",
      stderr: expect.stringContaining("Allowed choices are publication, review, merge"),
    });
    expect(cli("pr", "plan", "--help")).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("Checking --body-file also requires --assessment"),
    });
    expect(cli("review", "request", "--help")).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("Pass --assessment when the target branch requires assessed review intake"),
    });
    expect(readdirSync(scratch)).toEqual([]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
