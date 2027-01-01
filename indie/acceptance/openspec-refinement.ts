import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { discoverySchema } from "../discovery/model.ts";
import { run } from "../process.ts";
import {
  afterCompaction,
  beforeCompaction,
  finalArtifacts,
  initialArtifacts,
  operatorEdit,
  summaryFacts,
  type Amendment,
  type RefinementTurn,
} from "./fixtures/morris-refinement.ts";
import {
  complete,
  completionSchema,
  fixtureHome,
  messageText,
  PiTerminal,
  readJson,
  seedSession,
  temporary,
  tool,
  writeJson,
} from "./pi-terminal-fixture.ts";

const change = "staging-upload-recovery";
const directory = `openspec/changes/${change}`;
const specs = "specs/staging-recovery/spec.md";
const files = ["proposal.md", "design.md", specs, "tasks.md"] as const;
const stalePrompt = "Try the earlier verification edit. Report if my external edit prevents it.";
const bytes = (text: string) => Buffer.byteLength(text);
const envelope = z.object({
  messages: z.array(z.unknown()),
  tools: z.array(z.unknown()).optional(),
});
const metric = (value: number) => Math.round(value * 10) / 10;

function nativeArtifacts(morris: typeof initialArtifacts) {
  const specification = morris["spec.md"];
  const outcome = /### Recover from a timeout\n\n([^\n]+)/u.exec(specification)?.[1];
  const acceptance = /\*\*Acceptance\*\*\n\n- ([^\n]+)/u.exec(specification)?.[1];
  const decisions = specification.indexOf("## Decisions");
  assert(outcome !== undefined && acceptance !== undefined && decisions > 0);

  return {
    "proposal.md": [
      "## Why",
      "",
      "Recover staging uploads while keeping the operator in control.",
      "",
      "## What Changes",
      "",
      "- Define staging upload recovery.",
      "",
      "## Capabilities",
      "",
      "### New Capabilities",
      "",
      "- `staging-recovery`: Recover uploads after a timeout.",
      "",
      "### Modified Capabilities",
      "",
      "## Impact",
      "",
      "Staging upload client and its acceptance fixtures.",
      "",
    ].join("\n"),
    "design.md": `# Recovery design\n\n${specification.slice(decisions)}`,
    [specs]: `## ADDED Requirements\n\n### Requirement: Recover staging uploads\n${outcome}\n\n#### Scenario: Upload times out\n- **WHEN** a staging upload times out\n- **THEN** ${acceptance}\n`,
    "tasks.md": morris["plan.md"]
      .replace("### Implement recovery", "## 1. Recovery\n\n- [ ] 1.1 Implement recovery")
      .replace("### Exercise recovery", "- [ ] 1.2 Exercise recovery")
      .replaceAll("spec.md#recover-from-a-timeout", `${specs}#requirement-recover-staging-uploads`),
  };
}

function target(amendment: Amendment): (typeof files)[number] {
  if (amendment.file === "plan.md") {
    return "tasks.md";
  }

  if (amendment.before.startsWith("### ")) {
    return "design.md";
  }

  return specs;
}

type Call = { name: string; args: object; expect: RegExp; artifactRead?: true };

type RequestMetric = {
  turn: number;
  input: number;
  messages: number;
  output: number;
  schemas: number;
  artifactRead: boolean;
  outputOfRead: number;
  writeArgs: number;
  providerMs: number;
  omittedReads: number;
  tool: string | null;
};

async function benchmark(strategy: "full" | "scoped", cache: "warm" | "expired") {
  let step: RefinementTurn = { prompt: "Draft the staging recovery change." };
  let turn = 0;
  let calls: Call[] = [];
  let sent = 0;
  let summarize = false;
  const reads = new Map<string, string>();
  let priorTaskRevision: string | undefined;
  const errors: unknown[] = [];
  const measured: RequestMetric[] = [];
  const turnMs: number[] = [];
  const retainedFacts = new Set<string>();
  const initial = nativeArtifacts(initialArtifacts);
  const final = nativeArtifacts(finalArtifacts);
  const path = (file: string) => `${directory}/${file}`;
  const cli = (args: string, expect: RegExp): Call => ({
    name: "bash",
    args: { command: `openspec ${args}`, outputMode: "pipe", reason: step.prompt },
    expect,
  });
  const validation = () =>
    cli(`validate ${change} --type change --strict --no-interactive --json`, /"valid": true/u);
  const read = (file: string): Call => ({
    name: "read",
    args: { path: path(file) },
    expect: /\S/u,
    artifactRead: true,
  });
  const edit = (amendment: Amendment, expect = /successfully replaced/iu): Call => ({
    name: "edit",
    args: {
      path: path(target(amendment)),
      reason: step.prompt,
      edits: [{ oldText: amendment.before, newText: amendment.after }],
    },
    expect,
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(http) {
      const start = performance.now();
      try {
        assert.equal(new URL(http.url).pathname, "/v1/chat/completions");
        const raw = await http.text();
        const body: unknown = JSON.parse(raw);
        const request = completionSchema.parse(body);
        const wire = envelope.parse(body);
        const system = request.messages
          .filter(({ role }) => role === "system")
          .map(messageText)
          .join("\n");
        const index = system
          .split("\n")
          .findLast((line) => line.startsWith("OpenSpec artifact index: "));
        const last = request.messages.at(-1);
        assert(last !== undefined);
        const previous = calls[sent - 1];
        const respond = (text: string, call?: Call) => {
          const args = call === undefined ? 0 : bytes(JSON.stringify(call.args));
          measured.push({
            turn,
            input: bytes(raw),
            messages: bytes(JSON.stringify(wire.messages)),
            output: call === undefined ? bytes(text) : bytes(call.name) + args,
            schemas: wire.tools === undefined ? 0 : bytes(JSON.stringify(wire.tools)),
            artifactRead: call?.artifactRead === true,
            outputOfRead:
              summarize || previous?.artifactRead !== true ? 0 : bytes(messageText(last)),
            writeArgs: call?.name === "edit" || call?.name === "write" ? args : 0,
            providerMs: performance.now() - start,
            omittedReads: request.messages.filter(
              (message) =>
                message.role === "tool" &&
                messageText(message).startsWith("[Older OpenSpec read of "),
            ).length,
            tool: call?.name ?? null,
          });
          if (call === undefined) {
            return complete({ role: "assistant", content: text }, request.model);
          }

          assert(
            request.tools?.some(({ function: fn }) => fn.name === call.name) === true,
            call.name,
          );
          sent++;

          return complete(
            tool(call.name, call.args, `native-${String(turn)}-${String(sent)}`),
            request.model,
            "tool_calls",
          );
        };
        if (summarize) {
          const present = summaryFacts.filter((fact) =>
            request.messages.some((message) => messageText(message).includes(fact)),
          );
          for (const fact of present) {
            retainedFacts.add(fact);
          }

          return respond(
            present.length === 0 ? "The operator kept the change in review." : present.join(" "),
          );
        }

        if (previous !== undefined) {
          assert.equal(last.tool_call_id, `native-${String(turn)}-${String(sent)}`);
          assert.match(messageText(last), previous.expect, `Turn ${String(turn)} ${previous.name}`);
          if (previous.artifactRead === true) {
            const { path: name } = z.object({ path: z.string() }).parse(previous.args);
            reads.set(name, messageText(last));
          }
        } else {
          assert(messageText(last).includes(step.prompt), messageText(last));
          for (const fact of step.evidence ?? []) {
            assert(
              request.messages.some((message) => messageText(message).includes(fact)),
              `Missing context: ${fact}`,
            );
          }
          assert.match(system, /Inquiry and planning only/u);
          if (strategy === "scoped" && (turn === 1 || step === afterCompaction[0])) {
            assert.match(system, /No prior artifact baseline on this branch/u);
          }

          if (turn === 1) {
            calls = files.map((file) => ({
              name: "write",
              args: { path: path(file), content: initial[file] },
              expect: /successfully wrote/iu,
            }));
            calls.push(validation());
          } else if (step.holdRevision === true) {
            priorTaskRevision = /"revision":"([a-f\d]+)"/u.exec(index ?? "")?.[1];
            calls = [read("tasks.md")];
          } else if (step.prompt === stalePrompt) {
            if (strategy === "scoped") {
              assert(priorTaskRevision !== undefined);
              assert.match(
                system,
                /OpenSpec artifact changes since last observation: .*tasks\.md/u,
              );
              assert(index !== undefined && !index.includes(`"revision":"${priorTaskRevision}"`));
            }

            calls = [
              edit(operatorEdit, /could not|not found|exact text|did not match/iu),
              read("tasks.md"),
            ];
          } else if (step.amendments !== undefined) {
            const targets = [...new Set(step.amendments.map(target))];
            if (
              targets.includes("tasks.md") &&
              (targets.includes(specs) || step.prompt.startsWith("Reconcile"))
            ) {
              targets.unshift(specs);
            }

            if (strategy === "full") {
              calls = [
                cli(`instructions apply --change ${change} --json`, /"contextFiles"/u),
                ...files.map(read),
              ];
            } else {
              assert(
                index !== undefined,
                "Scoped refinement must receive the selected artifact index",
              );
              for (const file of targets) {
                assert(index.includes(path(file)), `Missing artifact path: ${file}`);
              }
              calls = [...new Set(targets)].map(read);
            }

            calls.push(...step.amendments.map((item) => edit(item)), validation());
          }
        }

        const next = calls[sent];
        if (
          step.prompt.startsWith("Require explicit") &&
          next?.name === "edit" &&
          previous?.artifactRead === true
        ) {
          assert.match(
            reads.get(path(specs)) ?? "",
            /A matching receipt prevents a duplicate write\./u,
          );
          assert.match(
            reads.get(path("tasks.md")) ?? "",
            /Receipt lookup happens before any retry\./u,
          );
          if (strategy === "scoped") {
            assert.match(system, /Check requirement-to-task and design consistency/u);
          }
        }

        if (next !== undefined) {
          return respond("", next);
        }

        if (step.prompt === stalePrompt) {
          assert(reads.get(path("tasks.md"))?.includes(operatorEdit.after) === true);
        }

        const marker = `Native refinement turn ${String(turn)} settled.`;
        const reply = step.prompt.startsWith("Require explicit")
          ? "The task previously allowed a retry after lookup. The new requirement calls for operator confirmation when the receipt is missing, so I aligned the task with it."
          : step.reply;
        return respond(reply === undefined ? marker : `${reply}\n\n${marker}`);
      } catch (error) {
        errors.push(error);
        return new Response(String(error), { status: 400 });
      }
    },
  });

  const home = await temporary("st-os-refine-");
  try {
    assert(server.port !== undefined);
    const { agent, project, state, env } = await fixtureHome(home, {
      port: server.port,
      config: {
        idleTrim: { cacheTtlMsByRoute: { "fixture/tiny": cache === "warm" ? 3_600_000 : 1 } },
      },
    });
    env["OPENSPEC_TELEMETRY"] = "0";
    await writeJson(join(agent, "settings.json"), {
      ...z.looseObject({}).parse(await readJson(join(agent, "settings.json"))),
      compaction: { enabled: false, keepRecentTokens: 750 },
    });
    await run("openspec", ["new", "change", change, "--json"], {
      cwd: project,
      env,
      timeout: 10_000,
    });
    await mkdir(join(project, directory, "specs/staging-recovery"), { recursive: true });
    const session = (
      await seedSession(
        `
import {SessionManager} from '@earendil-works/pi-coding-agent';
const session=SessionManager.create(process.argv[1]);
session.appendMessage({role:'user',content:'Plan staging recovery. Production credentials are out of scope.',timestamp:Date.now()});
console.log(session.getSessionFile());
`,
        env,
        [project],
      )
    ).trim();
    const runTurn = async (terminal: PiTerminal, input: RefinementTurn) => {
      step = input;
      sent = 0;
      calls = [];
      reads.clear();
      turn++;
      const started = performance.now();
      await terminal.send(`${step.prompt}\r`);
      await terminal.wait(() => {
        if (errors.length > 0) {
          throw new Error(`Provider failed on turn ${String(turn)}`, { cause: errors[0] });
        }

        return terminal.text().includes(`Native refinement turn ${String(turn)} settled.`);
      }, step.prompt);
      turnMs.push(metric(performance.now() - started));
    };
    let beforeCompact = "";
    let compactionMs = 0;
    let terminal = new PiTerminal({ project, env, session });
    try {
      await terminal.contains("Plan staging recovery.");
      await terminal.send(`/openspec ${change}\r`);
      await terminal.contains("OpenSpec");
      await runTurn(terminal, step);
      for (const item of beforeCompaction) {
        await runTurn(terminal, item);
      }
      const tasks = join(project, path("tasks.md"));
      const old = await readFile(tasks, "utf8");
      assert(old.includes(operatorEdit.before));
      await writeFile(tasks, old.replace(operatorEdit.before, operatorEdit.after));
      await runTurn(terminal, { prompt: stalePrompt });
      assert.equal(
        await readFile(tasks, "utf8"),
        old.replace(operatorEdit.before, operatorEdit.after),
      );

      beforeCompact = await readFile(session, "utf8");
      const start = performance.now();
      summarize = true;
      await terminal.send("/compact\r");
      await terminal.wait(async () => {
        if (errors.length > 0) {
          throw new Error("Native compaction failed", { cause: errors[0] });
        }

        return (await readFile(session, "utf8")).includes('"type":"compaction"');
      }, "Expected Pi compaction");
      summarize = false;
      compactionMs = metric(performance.now() - start);
      assert.deepEqual(retainedFacts, new Set(summaryFacts));
      await terminal.close();
      terminal = new PiTerminal({ project, env, session });
      await terminal.contains("Session compacted 1 time");
      for (const item of afterCompaction) {
        await runTurn(terminal, item);
      }
      await terminal.send("/plan-approve\r");
      await terminal.contains("Authorize local OpenSpec implementation");
      await terminal.send("\x1b");
      await terminal.wait(
        () => !terminal.text().includes("Authorize local OpenSpec implementation"),
        "Review did not cancel",
      );
    } finally {
      await terminal.close();
    }

    for (const file of files) {
      assert.equal(await readFile(join(project, path(file)), "utf8"), final[file], file);
    }
    using db = new Database(join(state, "discoveries.sqlite"), { readonly: true });
    const rows = db.query<{ record: string }, []>("SELECT record FROM discoveries").all();
    assert.equal(rows.length, 1);
    const saved = discoverySchema.parse(JSON.parse(rows[0]?.record ?? "null"));
    assert.equal(saved.openSpec?.change, change);
    assert.equal(saved.openSpec.approval, undefined);
    assert.equal(saved.specification, undefined);
    assert.equal(saved.handoff, undefined);
    assert.equal(saved.leadPlan.draft, null);
    assert(
      (await readFile(session, "utf8")).startsWith(beforeCompact),
      "Compaction must retain the full transcript",
    );
    assert.deepEqual(errors, []);

    const input = measured.reduce((sum, item) => sum + item.input, 0);
    const output = measured.reduce((sum, item) => sum + item.output, 0);

    return {
      strategy,
      cache,
      turns: turn,
      requests: measured.length,
      artifactReads: measured.filter((item) => item.artifactRead).length,
      artifactReadBytes: measured.reduce((sum, item) => sum + item.outputOfRead, 0),
      requestBytes: input,
      responsePayloadBytes: output,
      estimatedInputTokens: Math.ceil(input / 4),
      estimatedOutputTokens: Math.ceil(output / 4),
      cacheReadTokens: null,
      cacheWriteTokens: null,
      peakMessageBytes: Math.max(...measured.map((item) => item.messages)),
      peakOmittedReads: Math.max(...measured.map((item) => item.omittedReads)),
      writeArgumentBytes: measured.reduce((sum, item) => sum + item.writeArgs, 0),
      compactionMs,
      turnMs,
      perRequest: measured,
    };
  } finally {
    await server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}

const {
  values: { "full-only": fullOnly, "verify-trim": verifyTrim },
} = parseArgs({
  options: { "full-only": { type: "boolean" }, "verify-trim": { type: "boolean" } },
});
const results = [];
for (const cache of ["warm", "expired"] as const) {
  const full = await benchmark("full", cache);
  if (fullOnly === true) {
    results.push({ full });
    continue;
  }

  const scoped = await benchmark("scoped", cache);
  assert.equal(scoped.turns, full.turns);
  assert.equal(scoped.writeArgumentBytes, full.writeArgumentBytes);
  assert(scoped.artifactReads < full.artifactReads, `${cache}: scoped artifact read count`);
  assert(scoped.requestBytes < full.requestBytes, `${cache}: scoped provider bytes`);
  if (verifyTrim === true) {
    if (cache === "warm") {
      assert.equal(scoped.peakOmittedReads, 0, "A warm projection must keep its prefix");
    } else {
      assert(
        scoped.peakOmittedReads > 0,
        "The expired scoped run must shorten at least one verified read",
      );
    }
  }

  results.push({ full, scoped });
}
console.log(
  JSON.stringify({ workload: "morris-refinement-v1", path: "native-openspec", results }, null, 2),
);
