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
  expect(
    parseCommand(["messages", "ack", "12345678"], { CODEX_THREAD_ID: "thread" }).positionals,
  ).toEqual(["ack", "12345678"]);
  expect(
    parseCommand(["history", "policy", "owner/repo", "--policy-version", "2"], {}).values[
      "policy-version"
    ],
  ).toBe("2");
});

test("Publisher discovers skill workflows and review help offline", () => {
  const scratch = mkdtempSync(join(tmpdir(), "publisher-skill-"));
  const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const cli = (args: string[], env: NodeJS.ProcessEnv = { CODEX_THREAD_ID: "skill-fixture" }) => {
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
      { cwd: scratch, env },
    );

    return {
      code: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  };
  const stdout = (...args: string[]) => {
    const result = cli(args);
    expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
    return result.stdout;
  };
  try {
    expect(stdout("--help")).toBe(stdout("skill"));
    const conventional = { CODEX_THREAD_ID: "skill-fixture", OCTO_MANAGER_AGENT: "0" };
    const human = cli(["--help"], conventional);
    expect(human.code).toBe(0);
    expect(human.stdout).toStartWith("Usage: publisher");
    expect(human.stdout).toContain("skill [topic]");
    expect(cli(["pr", "plan", "--help"], conventional).stdout).toStartWith(
      "Usage: publisher pr plan",
    );
    expect(cli(["--agent", "--help"], conventional).stdout).toBe(stdout("skill"));
    expect(stdout("skill")).toContain("publisher skill review");
    expect(stdout("skill", "review")).toContain(
      "--assessment assessment.json --body-file description.md",
    );
    expect(stdout("skill", "publication")).toContain("publisher publication show RECEIPT_ID");
    expect(stdout("skill", "--help")).toContain('"publication"');
    const invalid = cli(["skill", "../review"]);
    expect({ code: invalid.code, stdout: invalid.stdout }).toEqual({ code: 1, stdout: "" });
    expect(invalid.stderr).toContain("Allowed choices are publication, review, merge");
    const planHelp = stdout("pr", "plan", "--help");
    expect(planHelp).toStartWith("# Assess and request an independent PR review");
    expect(planHelp).toContain("Usage: publisher pr plan");
    expect(planHelp).toContain("Checking --body-file also requires --assessment");
    const requestHelp = stdout("review", "request", "--help");
    expect(requestHelp).toStartWith("# Assess and request an independent PR review");
    expect(requestHelp).toContain(
      "Pass --assessment when the target branch requires assessed review intake",
    );
    const fullOption = /^\s+--full\s+Full read-only inspection/mu;
    expect(requestHelp).not.toMatch(fullOption);
    expect(stdout("review", "status", "--help")).toMatch(fullOption);
    const humanStatusHelp = cli(["review", "status", "--help"], conventional);
    expect(humanStatusHelp.code).toBe(0);
    expect(humanStatusHelp.stdout).toMatch(fullOption);
    expect(stdout("pr", "publish", "--help")).toStartWith("# Publish a caller-written PR");
    expect(stdout("merge", "--help")).toStartWith("# Assess readiness and merge an authorized PR");
    expect(readdirSync(scratch)).toEqual([]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
