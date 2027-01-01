import { PhotonImage } from "@silvia-odwyer/photon-node";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import sage from "../resources/sage-midnight.json" with { type: "json" };
import { sageFixture } from "./markdown-theme.ts";
import {
  complete,
  completionSchema,
  messageText,
  outputArgument,
  PiTerminal,
  seedSession,
  temporary,
  tool,
  writeJson,
} from "./pi-terminal-fixture.ts";

const document =
  "# Skill heading\n\n- first item\n- **second item**\n\n[Documentation](https://example.com/skill)\n\n```ts\nconst answer = 42;\n```\n";
const referencePath = "skills/demo/references/verification.md";
const reference = [
  "# Render verification",
  "",
  "Render the saved view at its intended width.",
  "",
  "```sh",
  "render report --width 1280",
  "```",
  "",
  "| Check | Evidence |",
  "| --- | --- |",
  "| Layout | Labels fit |",
  "| Data | Totals match |",
];
const continuation = "[2 more lines in file. Use offset=13 to continue.]";
const expectedRange = `${reference.join("\n")}\n\n${continuation}`;
const yamlPath = "references/metrics.yaml";
const yamlExcerpt = [
  "- name: run_metrics",
  "  fields:",
  "    - name: completion_pct",
  "      description: Runs completed, rounded to 2 decimals. NULL when no runs are recorded.",
  "      default: NULL",
  "      precision: 2",
  "    - name: sample_count",
  "      description: NULL when the first sample is pending.",
  "      enabled: true",
];
const yamlOffset = 116 - yamlExcerpt.length;
const yamlContinuation = "[72 more lines in file. Use offset=116 to continue.]";
const expectedYaml = `${yamlExcerpt.join("\n")}\n\n${yamlContinuation}`;
const ordinary = "A plain text read.\n";
const fallbackCalls = [
  { id: "ordinary-read", args: { path: "ordinary.txt" } },
  { id: "missing-read", args: { path: "missing/SKILL.md" } },
  { id: "range-read", args: { path: "skills/demo/SKILL.md", limit: 2 } },
  { id: "truncated-read", args: { path: "large/SKILL.md" } },
];
const transcriptEntry = z.object({ message: z.object({ role: z.string() }).loose().optional() });
const toolResult = z.object({
  toolName: z.string(),
  toolCallId: z.string(),
  isError: z.boolean(),
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
  details: z.object({ truncation: z.object({ truncated: z.boolean() }).optional() }).optional(),
});

const outputOption = outputArgument();
if (outputOption === undefined) {
  throw new Error("Usage: bun acceptance/skill-rendering.ts --output DIRECTORY");
}

const output = resolve(outputOption);
await mkdir(output, { recursive: true });
const home = await temporary("studio-skill-ui-");
const requests: unknown[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(incoming) {
    const raw: unknown = await incoming.json();
    const request = completionSchema.parse(raw);
    requests.push(raw);
    assert.equal(
      request.tools?.some(({ function: entry }) => entry.name === "read"),
      true,
      "Native read tool was not offered",
    );
    const step = requests.length;
    if (step === 1) {
      return complete(
        tool("read", { path: "skills/demo/SKILL.md" }, "skill-read"),
        "tiny",
        "tool_calls",
      );
    }

    const last = request.messages.at(-1);
    assert(last !== undefined);
    if (step === 2) {
      assert.equal(messageText(last), document);
      return complete({ role: "assistant", content: "Skill result ready." });
    }

    if (step === 3) {
      return complete(
        tool("read", { path: referencePath, offset: 1, limit: reference.length }, "reference-read"),
        "tiny",
        "tool_calls",
      );
    }

    if (step === 4) {
      assert.equal(messageText(last), expectedRange);
      return complete({ role: "assistant", content: "Reference ready." });
    }

    if (step === 5) {
      return complete(
        tool(
          "read",
          { path: yamlPath, offset: yamlOffset, limit: yamlExcerpt.length },
          "yaml-read",
        ),
        "tiny",
        "tool_calls",
      );
    }

    if (step === 6) {
      assert.equal(messageText(last), expectedYaml);
      return complete({ role: "assistant", content: "Metrics ready." });
    }

    const fallback = fallbackCalls[step - 7];
    if (fallback !== undefined) {
      return complete(tool("read", fallback.args, fallback.id), "tiny", "tool_calls");
    }

    assert.equal(step, 11);
    assert.match(messageText(last), /Showing lines/u);
    return complete({ role: "assistant", content: "Native read checks complete." });
  },
});

try {
  const port = server.port;
  assert(port !== undefined, "The skill fixture provider did not bind a loopback port");
  const { project, agent, env } = await sageFixture(home);
  await mkdir(join(project, "skills/demo/references"), { recursive: true });
  await mkdir(join(project, "large"));
  await writeFile(join(project, "skills/demo/SKILL.md"), document);
  await writeFile(
    join(project, referencePath),
    [...reference, "", "Out-of-range appendix."].join("\n"),
  );
  await mkdir(join(project, "references"));
  await writeFile(
    join(project, yamlPath),
    "# Previous metric\n".repeat(yamlOffset - 1) +
      yamlExcerpt.join("\n") +
      "\n# Later metric".repeat(72),
  );
  await writeFile(join(project, "ordinary.txt"), ordinary);
  await writeFile(
    join(project, "large/SKILL.md"),
    `${"\n".repeat(1999)}# Retained heading\n${"Omitted section\n".repeat(200)}`,
  );
  await writeJson(join(agent, "models.json"), {
    providers: {
      fixture: {
        baseUrl: `http://127.0.0.1:${String(port)}/v1`,
        api: "openai-completions",
        apiKey: "fixture",
        models: [{ id: "tiny", contextWindow: 32768, maxTokens: 2048 }],
      },
    },
  });
  const session = (
    await seedSession(
      `
import { SessionManager } from "@earendil-works/pi-coding-agent";
const session = SessionManager.create(${JSON.stringify(project)});
session.appendMessage({ role: "user", content: "Open the native skill-read fixture.", timestamp: Date.now() });
session.appendMessage({
  role: "assistant", content: [{ type: "text", text: "Native fixture ready." }], api: "openai-completions", provider: "fixture",
  model: "tiny", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop", timestamp: Date.now(),
});
console.log(session.getSessionFile());`,
      env,
    )
  ).trim();
  const terminal = new PiTerminal({
    project,
    env,
    output,
    session,
    mode: "regular",
    columns: 100,
    rows: 32,
  });
  try {
    await terminal.contains("Native fixture ready.");
    await terminal.send("Read the representative skill.\r");
    await terminal.contains("Skill result ready.");
    await terminal.contains("[skill] demo");
    assert(!terminal.text().includes("# Skill heading"), terminal.text());
    await terminal.capture("skill-collapsed");
    await terminal.send("\x0f");
    await terminal.contains("const answer = 42;");
    assert(!terminal.text().includes("# Skill heading"), terminal.text());
    assert(!terminal.text().includes("**second item**"), terminal.text());
    await terminal.capture("skill-expanded");
    const { screen } = terminal;
    const blankRow = screen.display.findIndex((line, row) => {
      const cell = screen.cell(row, screen.columns - 1);

      return (
        line.trim() === "" &&
        cell.data === " " &&
        cell.fg === "default" &&
        cell.bg === "default" &&
        !cell.reverse
      );
    });
    assert(blankRow >= 0, "Expected a blank terminal cell with default colors");
    const image = PhotonImage.new_from_byteslice(
      await Bun.file(join(output, "skill-expanded-100.png")).bytes(),
    );
    try {
      const pixel = (blankRow * 21 * image.get_width() + (screen.columns - 1) * 10) * 4;
      assert.deepEqual(
        [...image.get_raw_pixels().slice(pixel, pixel + 4)],
        [13, 21, 19, 255],
        "Sage-painted skill output must use Sage Midnight for blank terminal cells",
      );
    } finally {
      image.free();
    }
    await terminal.resize(60, 32);
    await terminal.contains("Documentation");
    await terminal.contains("const answer = 42;");
    await terminal.capture("skill-expanded");
    await terminal.send("\x0f");
    await terminal.wait(
      () => !terminal.text().includes("Skill heading"),
      "Collapse retains the native compact read",
    );
    await terminal.contains("[skill] demo");
    await terminal.capture("skill-collapsed");
    await terminal.resize(100, 32);
    await terminal.send("Read the verification reference.\r");
    await terminal.contains("Reference ready.");
    await terminal.send("\x0f");
    await terminal.contains(`${referencePath}:1-${String(reference.length)}`);
    await terminal.contains(continuation);
    terminal.assertStyledText("Render verification", { bold: true });
    await terminal.contains("render report --width 1280");
    assert.match(terminal.text(), /│\s*Data\s*│\s*Totals match\s*│/u);
    assert.doesNotMatch(
      terminal.text(),
      /# Render verification|```sh|\| Check \| Evidence \||Out-of-range appendix/u,
    );
    await terminal.capture("markdown-reference-expanded");
    await terminal.send("\x0f");
    await terminal.resize(100, 26);
    await terminal.send("Read the metrics excerpt.\r");
    await terminal.contains("Metrics ready.");
    await terminal.send("\x0f");
    await terminal.contains(`${yamlPath}:${String(yamlOffset)}-115`);
    await terminal.contains(yamlContinuation);
    const noticeRow = terminal.screen.display.findIndex((line) => line.trim() === yamlContinuation);
    assert(noticeRow > 0 && terminal.screen.rowText(noticeRow - 1).trim() === "", terminal.text());
    terminal.assertStyledText(yamlContinuation, { fg: sage.colors.muted, lines: [noticeRow] });
    const defaultRow = terminal.screen.display.findIndex((line) => line.includes("default: NULL"));
    terminal.assertStyledText("description", { fg: sage.vars.syntaxMember });
    terminal.assertStyledText("NULL when no runs are recorded.", { fg: sage.colors.syntaxString });
    terminal.assertStyledText("NULL when the first sample is pending.", {
      fg: sage.colors.syntaxString,
    });
    terminal.assertStyledText("NULL", { fg: sage.vars.syntaxNull, lines: [defaultRow] });
    terminal.assertStyledText("true", { fg: sage.vars.syntaxBooleanTrue });
    assert.doesNotMatch(terminal.text(), /Previous metric|Later metric/u);
    await terminal.screen.writePng(join(output, "ranged-yaml.png"), { cellHeight: 23 });
    await terminal.send("\x0f");
    await terminal.resize(100, 32);
    await terminal.send("Read the fallback fixtures.\r");
    await terminal.contains("Native read checks complete.");
    await terminal.send("\x0f");
    await terminal.contains("[Truncated: showing 2000 of 2200 lines (2000 line limit)]");
    await terminal.contains("[Showing lines 1-2000 of 2201. Use offset=2001 to continue.]");
    terminal.assertStyledText("Retained heading", { fg: sage.colors.mdHeading, bold: true });
    assert.doesNotMatch(terminal.text(), /# Retained heading|Omitted section/u);
    await terminal.capture("private-fallbacks");

    const transcript = await readFile(session, "utf8");
    const results = new Map<string, z.infer<typeof toolResult>>();
    for (const line of transcript.trimEnd().split("\n")) {
      const { message } = transcriptEntry.parse(JSON.parse(line));
      if (message?.role !== "toolResult") {
        continue;
      }

      const result = toolResult.parse(message);
      results.set(result.toolCallId, result);
    }
    assert.equal(results.get("skill-read")?.toolName, "read");
    assert.deepEqual(results.get("skill-read")?.content, [{ type: "text", text: document }]);
    assert.deepEqual(results.get("reference-read")?.content, [
      { type: "text", text: expectedRange },
    ]);
    assert.deepEqual(results.get("yaml-read")?.content, [{ type: "text", text: expectedYaml }]);
    assert.deepEqual(results.get("ordinary-read")?.content, [{ type: "text", text: ordinary }]);
    assert.equal(results.get("missing-read")?.isError, true);
    assert.match(results.get("range-read")?.content[0]?.text ?? "", /more lines in file/u);
    assert.equal(results.get("truncated-read")?.details?.truncation?.truncated, true);
    assert.equal(requests.length, 11);
    await writeFile(join(output, "private-transcript.jsonl"), transcript);
    await writeJson(join(output, "private-provider-requests.json"), requests);
    await writeJson(join(output, "proof.json"), {
      nativePi: true,
      producer: "builtin read of a skill, a Markdown reference and YAML source",
      providerRequests: requests.length,
      modelAndPersistedReadBytesUnchanged: true,
      rangedReferenceRenderedWithContinuation: true,
      rangedYamlStyledWithSeparateContinuation: true,
      collapsedExpandedResize: [100, 60],
      plainTextErrorsAndTruncationRetained: true,
      captureMethod: "reconstruction of actual Pi PTY frames",
      externalInference: false,
    });
    console.log(
      "Native skill, ranged Markdown and YAML reads, expansion, collapse and resize, continuation, unchanged result bytes, and fallback receipts passed.",
    );
  } finally {
    await terminal.close();
    await writeJson(join(output, "cleanup.json"), {
      ownedPid: terminal.process.pid,
      exited: terminal.process.exitCode !== null || terminal.process.signalCode !== null,
    });
  }
} finally {
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}
