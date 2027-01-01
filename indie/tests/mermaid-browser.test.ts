import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  findMermaidBrowser,
  mermaidBrowserCandidates,
  missingMermaidBrowser,
} from "../diagram/mermaid-browser.ts";

async function workspace(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "studio-mermaid-browser-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

await test("browser candidates follow absolute PATH entries and include macOS applications", () => {
  const candidates = mermaidBrowserCandidates({
    platform: "darwin",
    home: "/Users/fixture",
    path: ["", "relative/bin", "/custom/bin", "/custom/bin"].join(delimiter),
  });
  assert.equal(candidates[0], "/custom/bin/google-chrome-stable");
  assert.equal(new Set(candidates).size, candidates.length);
  assert.ok(candidates.includes("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"));
  assert.ok(
    candidates.includes("/Users/fixture/Applications/Chromium.app/Contents/MacOS/Chromium"),
  );
  assert.ok(candidates.every((candidate) => candidate.startsWith("/")));
  assert.ok(!candidates.some((candidate) => candidate.includes("relative/bin")));
  assert.ok(
    mermaidBrowserCandidates({ platform: "linux", home: "/home/fixture", path: "" }).includes(
      "/usr/bin/chromium",
    ),
  );
  assert.deepEqual(
    mermaidBrowserCandidates({ platform: "win32", home: "C:\\Users\\fixture", path: "" }),
    [],
  );
});

await test("discovery skips missing, non-executable, and directory paths and follows executable symlinks", async (t) => {
  const directory = await workspace(t);
  const unreadable = join(directory, "not-executable");
  const browser = join(directory, "Chrome with spaces");
  const linked = join(directory, "chromium");
  await writeFile(unreadable, "placeholder", { mode: 0o600 });
  await writeFile(browser, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await symlink(browser, linked);
  const unavailable = [join(directory, "missing"), unreadable, directory];
  assert.equal(await findMermaidBrowser(unavailable), undefined);
  assert.equal(await findMermaidBrowser([...unavailable, linked, browser]), linked);
  await chmod(browser, 0o600);
  assert.equal(await findMermaidBrowser([linked]), undefined);
});

await test("only a missing bundled Chrome permits discovery", () => {
  const missing = "Mermaid CLI exited with 1 — Error: Could not find Chrome (ver. 148.0.7778.97).";
  assert.equal(missingMermaidBrowser(missing, undefined), true);
  assert.equal(missingMermaidBrowser(missing, "/explicit/chrome"), false);
  assert.equal(missingMermaidBrowser(missing, " "), false);
  assert.equal(
    missingMermaidBrowser("Failed to launch the browser process: No usable sandbox", undefined),
    false,
  );
  assert.equal(missingMermaidBrowser("Parse error on line 3", undefined), false);
  assert.equal(
    missingMermaidBrowser("Browser was not found at the configured executablePath", undefined),
    false,
  );
});

const invocation = z.object({
  args: z.array(z.string()),
  config: z.object({ securityLevel: z.string(), theme: z.string() }),
  browser: z.object({ executablePath: z.string() }).optional(),
});
const result = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("rendered"),
    sourcePath: z.string(),
    svgPath: z.string(),
    pngPath: z.string(),
  }),
  z.object({ status: z.literal("source-only"), sourcePath: z.string(), reason: z.string() }),
]);

async function render(t: TestContext, failure: string | undefined, explicit?: string) {
  const directory = await workspace(t);
  const bin = join(directory, "browser bin");
  await mkdir(bin);
  const browser = join(bin, "google-chrome-stable");
  await writeFile(browser, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const log = join(directory, "calls.jsonl");
  const renderer = join(directory, "mmdc.mjs");
  const source = "flowchart TD\n  A-->B\n";
  await writeFile(
    renderer,
    `#!${process.execPath}
import { appendFile, readFile, writeFile } from "node:fs/promises";
const args = process.argv.slice(2);
const opt = (flag) => args[args.indexOf(flag) + 1];
const config = JSON.parse(await readFile(opt("-c"), "utf8"));
const browser = args.includes("-p") ? JSON.parse(await readFile(opt("-p"), "utf8")) : undefined;
await appendFile(${JSON.stringify(log)}, JSON.stringify({ args, config, browser }) + "\\n");
if (!browser && ${JSON.stringify(failure)} !== undefined) {
  process.stderr.write(${JSON.stringify(failure ?? "")});
  process.exit(1);
}
const destination = opt("-o");
if (destination.endsWith(".svg")) await writeFile(destination, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
else await writeFile(destination, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0isAAAAASUVORK5CYII=", "base64"));
`,
    { mode: 0o700 },
  );
  const driver = join(directory, "driver.ts");
  const artifact = fileURLToPath(new URL("../diagram/mermaid-artifact.ts", import.meta.url));
  await writeFile(
    driver,
    `import { renderMermaidArtifact } from ${JSON.stringify(artifact)};
process.stdout.write(JSON.stringify(await renderMermaidArtifact(${JSON.stringify(join(directory, "artifacts"))}, ${JSON.stringify(source)}, { executable: ${JSON.stringify(renderer)} })));
`,
  );
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: bin };
  delete env["PUPPETEER_EXECUTABLE_PATH"];
  if (explicit !== undefined) {
    env["PUPPETEER_EXECUTABLE_PATH"] = explicit;
  }

  const rendered = result.parse(
    JSON.parse(execFileSync(process.execPath, [driver], { env, encoding: "utf8" })),
  );
  const calls = (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map((line) => invocation.parse(JSON.parse(line)));
  return { rendered, calls, browser, source };
}

await test("missing cached browser recovers SVG and PNG through the same renderer settings", async (t) => {
  for (const name of ["Chrome", "chrome", "chrome-headless-shell"]) {
    const { rendered, calls, browser, source } = await render(
      t,
      `Error: Could not find ${name} (ver. 158.0.8127.88)`,
    );
    assert.equal(rendered.status, "rendered");
    assert.equal(await readFile(rendered.sourcePath, "utf8"), source);
    assert.equal(calls.length, 3);
    const [initial, retried, png] = calls;
    assert.ok(initial && retried && png);
    assert.equal(initial.browser, undefined);
    assert.equal(retried.browser?.executablePath, browser);
    assert.equal(png.browser?.executablePath, browser);
    assert.deepEqual(retried.args.slice(0, -2), initial.args);
    assert.deepEqual(retried.config, initial.config);
    assert.deepEqual(png.config, initial.config);
    assert.equal(initial.config.securityLevel, "strict");
  }
});

await test("a successful Puppeteer setup is not overridden", async (t) => {
  const { rendered, calls } = await render(t, undefined);
  assert.equal(rendered.status, "rendered");
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.browser === undefined));
});

await test("explicit browser configuration and diagram errors do not trigger recovery", async (t) => {
  for (const [failure, explicit] of [
    ["Could not find Chrome", "/explicit/missing-browser"],
    ["Could not find Chrome", " "],
    ["Parse error on line 2", undefined],
  ] as const) {
    const { rendered, calls } = await render(t, failure, explicit);
    assert.ok(rendered.status === "source-only");
    assert.ok(rendered.reason.includes(failure));
    assert.equal(calls.length, 1);
  }
});
