import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchReviewRevision, reviewGitEnvironment } from "../reviews/git.ts";

test("Producer fetches only the pinned revisions using the GitHub CLI credential helper scoped to github.com", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "producer-review-auth-"));
  try {
    writeFileSync(
      join(cwd, "gh"),
      '#!/bin/sh\n[ "$*" = "auth git-credential get" ] || exit 1\n[ "$GH_TOKEN" = "fixture-token" ] || exit 1\ncat >/dev/null\nprintf "username=fixture\\npassword=fixture-token\\n"\n',
      { mode: 0o700 },
    );
    const env = reviewGitEnvironment({
      PATH: cwd + ":" + process.env["PATH"],
      HOME: cwd,
      GH_TOKEN: "fixture-token",
      GH_CONFIG_DIR: cwd,
      XDG_RUNTIME_DIR: cwd,
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/bus",
      GIT_CONFIG_COUNT: "1",
    });
    expect(env["GIT_CONFIG_COUNT"]).toBeUndefined();
    expect(env["GH_CONFIG_DIR"]).toBe(cwd);
    expect(env["XDG_RUNTIME_DIR"]).toBe(cwd);
    expect(env["DBUS_SESSION_BUS_ADDRESS"]).toBe("unix:path=/fixture/bus");
    const headSha = "a".repeat(40);
    const targetSha = "b".repeat(40);
    let args: string[] = [];
    await fetchReviewRevision(
      (command, timeout) => {
        args = command;
        expect(timeout).toBe(60_000);
        return Promise.resolve("");
      },
      { repository: "owner/project", number: "2", url: "https://github.com/owner/project/pull/2" },
      { headSha, targetSha, diffBase: targetSha },
    );
    const fetch = args.indexOf("fetch");
    expect(args.slice(fetch)).toEqual([
      "fetch",
      "--quiet",
      "--depth=1",
      "--no-tags",
      "--no-write-fetch-head",
      "https://github.com/owner/project.git",
      headSha,
      targetSha,
    ]);
    expect(args.join(" ")).not.toContain("fixture-token");
    const credentials = (host: string) =>
      execFileSync("git", [...args.slice(0, fetch), "credential", "fill"], {
        cwd,
        env,
        input: `protocol=https\nhost=${host}\n\n`,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
    expect(credentials("github.com")).toContain("password=fixture-token");
    expect(() => credentials("example.org")).toThrow();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
