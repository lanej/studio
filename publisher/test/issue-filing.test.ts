import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("issue file distinguishes a lost response from a rate-limited request", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-issue-file-"));
  try {
    const bin = join(directory, "bin");
    const preload = join(directory, "github-fixture.js");
    const report = join(directory, "report.md");
    const title = "Document pane loses focus";
    const body = "Focus returns to the lead after saving in the document pane.\n";
    const state = join(directory, "state");
    const issue = join(directory, "issue.json");
    await mkdir(bin);
    await writeFile(join(bin, "gh"), "#!/bin/sh\nprintf '%s\\n' test-token\n", { mode: 0o700 });
    await writeFile(report, body);
    await writeFile(
      preload,
      `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
      const repo = "https://api.github.com/repos/example/studio/issues";
      const html_url = "https://github.com/example/studio/issues/42";
      globalThis.fetch = async (input, options) => {
        const url = String(input);
        const method = options?.method;
        const saved = process.env.TEST_ISSUE_FILE;
        if (method === "POST" && url === repo) {
          const report = JSON.parse(options.body);
          appendFileSync(saved + ".posts", "POST\\n");
          if (process.env.TEST_ISSUE_POST === "limited")
            return Response.json({ message: "rate limit" }, { status: 429, headers: { "retry-after": "1" } });
          const record = { ...report, html_url, state: "open", updated_at: "2026-12-04T00:00:00Z" };
          writeFileSync(saved, JSON.stringify(record));
          if (process.env.TEST_ISSUE_POST === "delayed") {
            for (let attempt = 0; attempt < 300 && !existsSync(saved + ".release"); attempt++) await Bun.sleep(10);
            return Response.json(record, { status: 201 });
          }
          if (process.env.TEST_ISSUE_POST === "accepted") return Response.json(record, { status: 201 });
          throw new Error("Connection lost after the write");
        }
        if (method === "GET" && url.startsWith(repo + "?"))
          return Response.json(process.env.TEST_ISSUE_VISIBLE ? [JSON.parse(readFileSync(saved, "utf8"))] : []);
        if (method === "GET" && url === repo + "/42") {
          if (process.env.TEST_ISSUE_POST === "delayed") return Response.json({}, { status: 503 });
          return Response.json(JSON.parse(readFileSync(saved, "utf8")));
        }
        throw new Error("Unexpected mock request " + method + " " + url);
      };`,
    );

    async function run(
      subject: string,
      visible: boolean,
      { id = "case-42", repo = "example/studio", post = "lost" } = {},
    ) {
      const child = Bun.spawn(
        [
          process.execPath,
          "--preload",
          preload,
          "src/cli.ts",
          "--agent",
          "--state",
          state,
          "issue",
          "file",
          "--repo",
          repo,
          "--title",
          subject,
          "--body-file",
          report,
          "--request-id",
          id,
        ],
        {
          env: {
            ...process.env,
            PATH: `${bin}:${process.env["PATH"] ?? ""}`,
            TEST_ISSUE_FILE: id === "case-42" ? issue : join(directory, id),
            TEST_ISSUE_POST: post,
            TEST_ISSUE_VISIBLE: visible ? "1" : "",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, output, error] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code, output, error };
    }

    const invalid = await run(title, false, { repo: "example/K" });
    expect(invalid.code).toBe(1);
    expect(invalid.error).toContain("Expected --repo OWNER/REPO");

    const first = await run(title, false);
    expect(first.code).toBe(1);
    expect(first.output).toBe("");
    expect(first.error).toContain("unconfirmed");
    expect(first.error).toContain("--request-id case-42");

    const conflicting = await run("Another title", true);
    expect(conflicting.code).toBe(1);
    expect(conflicting.error).toContain("different input");

    const recovered = await run(title, true);
    expect(recovered.code).toBe(0);
    expect(recovered.error).toBe("");
    expect(recovered.output.trim()).toBe(
      JSON.stringify({ url: "https://github.com/example/studio/issues/42", requestId: "case-42" }),
    );
    expect(await run(title, false)).toEqual(recovered);
    expect(await readFile(issue + ".posts", "utf8")).toBe("POST\n");
    expect(await readFile(issue, "utf8")).toContain(JSON.stringify(body).slice(1, -1));

    const limited = await run(title, false, { id: "rate-limit", post: "limited" });
    expect(limited.code).toBe(1);
    expect(limited.error).toContain("GitHub rate limit; reads paused until");
    const accepted = await run(title, false, { id: "rate-limit", post: "accepted" });
    expect(accepted.code).toBe(0);
    expect(accepted.output.trim()).toBe(
      JSON.stringify({
        url: "https://github.com/example/studio/issues/42",
        requestId: "rate-limit",
      }),
    );
    expect(await readFile(join(directory, "rate-limit.posts"), "utf8")).toBe("POST\nPOST\n");

    const delayed = run(title, false, { id: "concurrent", post: "delayed" });
    const concurrentIssue = join(directory, "concurrent");
    for (let attempt = 0; attempt < 100 && !existsSync(concurrentIssue); attempt++) {
      await Bun.sleep(10);
    }
    const reconciled = await run(title, true, { id: "concurrent" });
    await writeFile(concurrentIssue + ".release", "");
    expect(reconciled.code).toBe(0);
    expect(await delayed).toEqual(reconciled);
    expect(await readFile(concurrentIssue + ".posts", "utf8")).toBe("POST\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
