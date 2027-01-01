import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { continueDiscovery } from "../discovery/interrogation-continuation.ts";
import { Discoveries } from "../discovery/store.ts";
import { saveDiscoveryPlan, applyDeliveryPolicy } from "../discovery/plan.ts";
import { discoverySchema } from "../discovery/model.ts";
import { draftDeliveryPolicy } from "../socrates/spec.ts";
import {
  editArtifacts,
  initialCoverage,
  structured,
  structuredChanges,
} from "./fixtures/structured-refinement.ts";
import { documentRevision, READ_TOOL } from "./socrates_fixture.ts";
import {
  addExtension,
  complete,
  completionSchema,
  fixtureHome,
  flat,
  messageText,
  PiTerminal,
  readJson,
  seedSession,
  temporary,
  tool,
  writeJson,
} from "./pi-terminal-fixture.ts";
import {
  afterCompaction,
  beforeCompaction,
  finalArtifacts,
  initialArtifacts,
  operatorEdit,
  question,
  summaryFacts,
  type Amendment,
  type Artifact,
  type RefinementTurn,
} from "./fixtures/morris-refinement.ts";

const validate = "validate_morris_documents";
const stale = "Try validating with the earlier plan revision to confirm my edit is protected.";
const bytes = (text: string) => Buffer.byteLength(text);
const wireContext = z.object({
  messages: z.array(z.unknown()),
  tools: z.array(z.unknown()).optional(),
});

type Call = { name: string; input: object; receipt: RegExp };

type Revisions = { expectedRevision?: string | undefined; planRevision?: string | undefined };

type Strategy = "markdown" | "full" | "incremental";

const writeTools = new Set([
  "write",
  "edit",
  "draft_specification",
  "draft_plan",
  "draft_socrates_specification",
  "draft_implementation_plan",
  "update_specification",
  "update_plan",
]);

function revisions(result: string): Revisions {
  return {
    expectedRevision: documentRevision(result, "specification"),
    planRevision: documentRevision(result, "plan"),
  };
}

async function benchmark(cache: "warm" | "expired", strategy: Strategy = "markdown") {
  const markdown = strategy === "markdown";
  let draftSpec = "draft_specification";
  let draftPlan = "draft_plan";
  let artifacts = initialArtifacts;
  let changes = structuredChanges(structured(artifacts), structured(artifacts));
  const queue: ("specification" | "plan")[] = [];
  let current: RefinementTurn = { prompt: "Begin Morris discovery." };
  let calls: Call[] = [];
  let sent = 0;
  let responseText = "";
  let held: Revisions | undefined;
  let heldPlan: ReturnType<typeof structured>["plan"] | undefined;
  let compacting = false;
  const summarized = new Set<string>();
  let draftDirectory: string | undefined;
  let turn = 0;
  const cacheTtlMs = cache === "warm" ? 3_600_000 : 1;
  const errors: unknown[] = [];
  const requests: {
    turn: number;
    kind: "refinement" | "compaction";
    requestBytes: number;
    messageBytes: number;
    toolSchemaBytes: number;
    responsePayloadBytes: number;
    writeArgumentBytes: number;
    tool: string | null;
    providerMs: number;
  }[] = [];
  const wallMs: number[] = [];
  const path = (file: Artifact) => {
    assert(draftDirectory !== undefined, "The host must create a private Morris draft directory");
    return join(draftDirectory, file);
  };
  const edited = ({ file, before, after }: Amendment): Call => ({
    name: "edit",
    input: {
      path: path(file),
      reason: current.prompt,
      edits: [{ oldText: before, newText: after }],
    },
    receipt: /successfully replaced/iu,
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
        const context = wireContext.parse(body);
        const respond = (text: string, call?: Call) => {
          const argumentBytes = call ? bytes(JSON.stringify(call.input)) : 0;
          requests.push({
            turn,
            kind: compacting ? "compaction" : "refinement",
            requestBytes: bytes(raw),
            messageBytes: bytes(JSON.stringify(context.messages)),
            toolSchemaBytes: context.tools === undefined ? 0 : bytes(JSON.stringify(context.tools)),
            responsePayloadBytes: call ? bytes(call.name) + argumentBytes : bytes(text),
            writeArgumentBytes: call && writeTools.has(call.name) ? argumentBytes : 0,
            tool: call?.name ?? null,
            providerMs: performance.now() - start,
          });
          if (call) {
            assert(
              request.tools?.some((item) => item.function.name === call.name) === true,
              `Tool missing: ${call.name}`,
            );

            return complete(
              tool(call.name, call.input, `refinement-${String(turn)}-${String(sent)}`),
              request.model,
              "tool_calls",
            );
          }

          return complete({ role: "assistant", content: text }, request.model);
        };
        if (compacting) {
          const facts = summaryFacts.filter((fact) =>
            request.messages.some((message) => messageText(message).includes(fact)),
          );
          for (const fact of facts) {
            summarized.add(fact);
          }

          return respond(
            facts.length > 0 ? facts.join(" ") : "No further decision evidence in this segment.",
          );
        }

        const last = request.messages.at(-1);
        assert(last !== undefined);
        if (last.role === "user" && messageText(last).startsWith(continueDiscovery)) {
          return respond(responseText);
        }

        if (sent === 0) {
          const user = request.messages.findLast((message) => message.role === "user");
          assert(user !== undefined);
          assert(
            messageText(user).includes(current.prompt),
            `Expected ${JSON.stringify(current.prompt)} after ${last.role}; latest user text was ${JSON.stringify(messageText(user))}`,
          );
          for (const item of current.evidence ?? []) {
            assert(
              request.messages.some((message) => messageText(message).includes(item)),
              `Missing context: ${item}`,
            );
          }
          if (turn === 1 && !markdown) {
            if (
              strategy === "full" &&
              request.tools?.some(({ function: fn }) => fn.name === "draft_implementation_plan") ===
                true
            ) {
              draftPlan = "draft_implementation_plan";
              draftSpec = "draft_socrates_specification";
            }

            calls = [
              {
                name: draftSpec,
                input: { ...structured(artifacts).spec, coverage: initialCoverage },
                receipt: /Draft saved/u,
              },
              { name: READ_TOOL, input: {}, receipt: /"revision"/u },
            ];
            queue.push("plan");
          } else if (turn === 1) {
            const prompt = request.messages
              .filter((message) => message.role === "system")
              .map(messageText)
              .join("\n");
            draftDirectory = /private discovery directory: ([^\n]+?)\. Read existing files/u.exec(
              prompt,
            )?.[1];
            calls = [
              ...(["spec.md", "plan.md"] as const).map(
                (file): Call => ({
                  name: "write",
                  input: { path: path(file), content: initialArtifacts[file] },
                  receipt: /successfully wrote/iu,
                }),
              ),
              { name: validate, input: {}, receipt: /Validated spec\.md and plan\.md/u },
            ];
          } else if (!markdown && current.amendments) {
            const next = editArtifacts(artifacts, current.amendments);
            changes = structuredChanges(structured(artifacts), structured(next));
            artifacts = next;
            if (changes.spec.length > 0) {
              queue.push("specification");
            }

            if (changes.plan.length > 0) {
              queue.push("plan");
            }

            calls = [{ name: READ_TOOL, input: {}, receipt: /"revision"/u }];
          } else if (current.amendments || current.holdRevision === true) {
            calls = [{ name: READ_TOOL, input: {}, receipt: /"revision"/u }];
          } else if (current.prompt === stale) {
            assert(held?.planRevision !== undefined);
            const receipt = /The Studio document changed after the agent read it/u;
            if (markdown) {
              calls = [{ name: validate, input: held, receipt }];
            } else if (strategy === "full") {
              assert(heldPlan !== undefined);
              calls = [
                {
                  name: draftPlan,
                  input: { ...heldPlan, expectedRevision: held.planRevision },
                  receipt,
                },
              ];
            } else {
              calls = [
                {
                  name: "update_plan",
                  input: {
                    expectedRevision: held.planRevision,
                    operations: [
                      {
                        op: "amend",
                        key: "implement-recovery",
                        changes: { description: operatorEdit.before },
                      },
                    ],
                  },
                  receipt,
                },
              ];
            }
          }
        } else {
          const previous = calls[sent - 1];
          assert(previous !== undefined);
          assert.equal(last.tool_call_id, `refinement-${String(turn)}-${String(sent)}`);
          assert.match(
            messageText(last),
            previous.receipt,
            `Turn ${String(turn)} ${previous.name}`,
          );
          if (previous.name === READ_TOOL) {
            const activeRevision = revisions(messageText(last));
            assert(
              activeRevision.expectedRevision !== undefined &&
                activeRevision.planRevision !== undefined,
            );
            if (!markdown && queue.length > 0) {
              const target = queue.shift();
              const next = structured(artifacts);
              if (target === "specification") {
                const coverage = { domains: initialCoverage.domains, assessments: [] };
                calls.push(
                  strategy === "full"
                    ? {
                        name: draftSpec,
                        input: {
                          ...next.spec,
                          expectedRevision: activeRevision.expectedRevision,
                          coverage,
                        },
                        receipt: /Draft saved/u,
                      }
                    : {
                        name: "update_specification",
                        input: {
                          expectedRevision: activeRevision.expectedRevision,
                          operations: changes.spec,
                          coverage: { assessments: [] },
                          deliveryPolicy: next.spec.deliveryPolicy,
                        },
                        receipt: /"revision"/u,
                      },
                );
              } else {
                calls.push(
                  strategy === "full" || turn === 1
                    ? {
                        name: draftPlan,
                        input: { ...next.plan, expectedRevision: activeRevision.planRevision },
                        receipt: /Draft saved/u,
                      }
                    : {
                        name: "update_plan",
                        input: {
                          expectedRevision: activeRevision.planRevision,
                          operations: changes.plan,
                        },
                        receipt: /"revision"/u,
                      },
                );
              }

              if (queue.length > 0) {
                calls.push({ name: READ_TOOL, input: {}, receipt: /"revision"/u });
              }
            } else if (current.amendments) {
              calls.push(...current.amendments.map(edited), {
                name: validate,
                input: activeRevision,
                receipt: /Validated spec\.md and plan\.md/u,
              });
            } else {
              held = activeRevision;
              if (!markdown) {
                heldPlan = structured(artifacts).plan;
              }
            }
          }

          if (current.prompt === stale) {
            assert.doesNotMatch(messageText(last), /Validated spec\.md/u);
          }
        }

        const next = calls[sent];
        if (next) {
          sent++;
          return respond("", next);
        }

        return respond(turn === 1 || current.amendments ? "Draft changes saved." : responseText);
      } catch (error) {
        errors.push(error);
        return new Response(String(error), { status: 400 });
      }
    },
  });
  const home = await temporary("st-refine-");
  try {
    assert(server.port !== undefined);
    const { agent, project, state, env } = await fixtureHome(home, {
      port: server.port,
      config: { idleTrim: { cacheTtlMsByRoute: { "fixture/tiny": cacheTtlMs } } },
    });
    const settingsPath = join(agent, "settings.json");
    const settings = z.looseObject({}).parse(await readJson(settingsPath));
    await writeJson(settingsPath, {
      ...settings,
      compaction: { enabled: false, keepRecentTokens: 750 },
    });
    const settledResponse = join(home, "settled-response.txt");
    const observer = join(home, "settled-response.ts");
    await writeFile(settledResponse, "");
    await writeFile(
      observer,
      `import { writeFileSync } from "node:fs";
export default function(pi) {
  let sequence = 0;
  pi.on("agent_settled", (event, ctx) => {
    if (event.aborted) return;
    const entry = ctx.sessionManager.getBranch().findLast(
      (item) => item.type === "message" && item.message.role === "assistant",
    );
    if (entry?.message.stopReason !== "stop") return;
    const text = entry.message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
    writeFileSync(${JSON.stringify(settledResponse)}, String(++sequence) + "\\n" + text);
  });
}`,
    );
    await addExtension(agent, observer);
    const session = (
      await seedSession(
        `
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { Discoveries } from './discovery/store.ts';
const session = SessionManager.create(process.argv[1]);
session.appendMessage({ role: 'user', content: 'Plan staging upload recovery. Discussion and review only.', timestamp: Date.now() });
if (process.argv[2] === "structured") {
  const db = new Discoveries();
  const record = db.create(process.argv[1], session.getSessionId(), "Staging upload recovery");
  db.change(record.id, row => {
    row.specification = { status: "interrogating", version: 1, authoringContract: "obligations-v1", draft: null, acceptedRevision: row.revision };
    row.leadPlan = { mode: "planning", draft: { summary: "Prepare staging recovery.", tasks: [] } };
  });
  db.close();
  session.appendCustomEntry("studio:discovery", { id: record.id, project: record.project, session: session.getSessionId() });
}
console.log(session.getSessionFile());
`,
        env,
        [project, markdown ? "markdown" : "structured"],
      )
    ).trim();

    const runTurn = async (terminal: PiTerminal, step: RefinementTurn, input = step.prompt) => {
      current = step;
      sent = 0;
      calls = [];
      turn++;
      const marker = `Refinement turn ${String(turn)} complete.`;
      responseText = step.reply === undefined ? marker : `${step.reply}\n\n${marker}`;
      const start = performance.now();
      await terminal.send(`${input}\r`);
      await terminal.wait(async () => {
        if (errors.length > 0) {
          throw new Error(`Provider failed on turn ${String(turn)}`, { cause: errors[0] });
        }

        return (
          terminal.text().includes(marker) &&
          (await readFile(settledResponse, "utf8")).includes(marker)
        );
      }, marker);
      wallMs.push(performance.now() - start);
    };

    let beforeCompact = "";
    let compactionWallMs = 0;
    const database = join(state, "discoveries.sqlite");
    const records = () => {
      using db = new Database(database, { readonly: true });
      return db.query<{ record: string }, []>("SELECT record FROM discoveries").all();
    };
    const draftState = () =>
      records().map(({ record }) =>
        z
          .object({
            leadPlan: z.unknown(),
            specification: z.object({
              markdown: z.unknown().optional(),
              draft: z.unknown(),
              status: z.string(),
            }),
          })
          .parse(JSON.parse(record)),
      );
    let terminal = new PiTerminal({ project, env, session });
    try {
      await terminal.contains("Plan staging upload recovery");
      if (markdown) {
        await runTurn(terminal, current, "/morris --markdown Staging upload recovery");
      } else {
        await runTurn(terminal, { prompt: "Draft the staging recovery specification and plan." });
      }

      for (const step of beforeCompaction) {
        await runTurn(terminal, step);
      }

      if (markdown) {
        const source = await readFile(path(operatorEdit.file), "utf8");
        assert(source.includes(operatorEdit.before));
        const operatorSource = source.replace(operatorEdit.before, operatorEdit.after);
        await writeFile(path(operatorEdit.file), operatorSource);
        const previousSettlement = Number((await readFile(settledResponse, "utf8")).split("\n")[0]);
        await terminal.send("/morris-validate\r");
        const validatedPlan = JSON.stringify(operatorSource);
        const saved = () => records().some(({ record }) => record.includes(validatedPlan));
        const busy = () => flat(terminal.text()).includes("Wait for the lead turn to settle");
        await terminal.wait(
          () => saved() || busy(),
          "Operator validation was neither saved nor rejected",
        );
        if (!saved()) {
          await terminal.wait(
            async () =>
              Number((await readFile(settledResponse, "utf8")).split("\n")[0]) > previousSettlement,
            "Morris automatic continuation did not settle before operator validation",
          );
          await terminal.send("/morris-validate\r");
        }

        await terminal.wait(saved, "Operator validation did not save the revised plan");
      } else {
        const record = discoverySchema.parse(JSON.parse(records()[0]?.record ?? "null"));
        artifacts = editArtifacts(artifacts, [operatorEdit]);
        const db = new Discoveries(state);
        try {
          db.change(record.id, (row) => {
            saveDiscoveryPlan(row, structured(artifacts).plan);
          });
        } finally {
          db.close();
        }
      }

      const beforeStale = draftState();
      await runTurn(terminal, { prompt: stale });
      assert.deepEqual(
        draftState(),
        beforeStale,
        "Rejected candidate changed the validated artifacts",
      );

      beforeCompact = await readFile(session, "utf8");
      const compactionStarted = performance.now();
      compacting = true;
      await terminal.send("/compact\r");
      await terminal.wait(async () => {
        if (errors.length > 0) {
          throw new Error("Compaction provider failed", { cause: errors[0] });
        }

        return (await readFile(session, "utf8")).includes('"type":"compaction"');
      }, "Pi did not persist a native compaction entry");
      compacting = false;
      compactionWallMs = performance.now() - compactionStarted;
      assert.deepEqual(
        summarized,
        new Set(summaryFacts),
        "Compaction must receive the decision evidence",
      );
      await terminal.close();

      terminal = new PiTerminal({ project, env, session });
      await terminal.contains("Session compacted 1 time");
      for (const step of afterCompaction) {
        await runTurn(terminal, step);
      }
      await terminal.send("/plan\r");
      await terminal.wait(
        () =>
          ["Implement recovery", "Exercise recovery"].every((title) =>
            terminal.inspectorLines().some((line) => line.includes(title)),
          ),
        "Plan review did not show both tasks",
      );
      await terminal.send("\x1b");
    } finally {
      await terminal.close();
    }

    if (markdown) {
      for (const file of ["spec.md", "plan.md"] as const) {
        assert.equal(
          await readFile(path(file), "utf8"),
          finalArtifacts[file],
          `${file} after resume and review`,
        );
      }
    }

    const rows = records();
    assert.equal(rows.length, 1);
    const accepted = z
      .object({
        approved: z.undefined().optional(),
        handoff: z.undefined().optional(),
        specification: z.object({
          status: z.literal("interrogating"),
          markdown: z.object({ spec: z.string(), plan: z.string() }).optional(),
          draft: z.object({
            blockingQuestions: z.array(z.string()),
            decisions: z.array(
              z.object({
                id: z.string(),
                disposition: z.string(),
                supersedes: z.string().optional(),
              }),
            ),
          }),
        }),
      })
      .parse(JSON.parse(rows[0]?.record ?? "null"));
    if (markdown) {
      assert.deepEqual(accepted.specification.markdown, {
        spec: finalArtifacts["spec.md"],
        plan: finalArtifacts["plan.md"],
      });
    } else {
      const record = discoverySchema.parse(JSON.parse(rows[0]?.record ?? "null"));
      const expected = structured(finalArtifacts);
      const policy = draftDeliveryPolicy(expected.spec);
      assert(policy !== undefined);
      assert.deepEqual(record.leadPlan.draft, applyDeliveryPolicy(expected.plan, policy));
      assert.deepEqual(record.specification?.draft, {
        ...expected.spec,
        coverage: initialCoverage,
      });
      assert.equal(record.specification.markdown, undefined);
      assert.equal(record.openSpec, undefined);
    }

    assert.deepEqual(accepted.specification.draft.blockingQuestions, [question]);
    assert.deepEqual(accepted.specification.draft.decisions, [
      { id: "D1", disposition: "superseded" },
      { id: "D2", disposition: "resolved", supersedes: "D1" },
    ]);
    const runtime = join(state, "runtime.sqlite");
    if (existsSync(runtime)) {
      using runtimeDb = new Database(runtime, { readonly: true });
      assert.equal(
        runtimeDb.query<{ count: number }, []>("SELECT count(*) AS count FROM records").get()
          ?.count,
        0,
      );
    }

    assert.deepEqual(await readdir(project), [".git"]);
    const transcript = await readFile(session, "utf8");
    for (const step of [...beforeCompaction, ...afterCompaction]) {
      assert(transcript.includes(step.prompt), step.prompt);
    }
    assert(
      transcript.startsWith(beforeCompact),
      "Compaction and resume must retain the full prior transcript",
    );
    assert.deepEqual(errors, []);

    const input = requests.reduce((sum, row) => sum + row.requestBytes, 0);
    const output = requests.reduce((sum, row) => sum + row.responsePayloadBytes, 0);
    const peakMessageBytes = Math.max(...requests.map((row) => row.messageBytes));
    const refinements = requests.filter(({ turn, kind }) => turn > 1 && kind === "refinement");
    const peakEditArgumentBytes = Math.max(...refinements.map((row) => row.writeArgumentBytes));
    if (markdown) {
      assert(
        !refinements.some(({ tool }) => tool === "write"),
        "A localized refinement rewrote an entire file",
      );
      assert(
        peakEditArgumentBytes <= 1_200,
        `Localized write argument grew to ${String(peakEditArgumentBytes)} bytes`,
      );
      assert(
        peakMessageBytes <= 135_000,
        `Peak provider messages grew to ${String(peakMessageBytes)} bytes`,
      );
      assert(input <= 11_000_000, `Cumulative provider requests grew to ${String(input)} bytes`);
    }

    if (strategy === "incremental") {
      assert(
        !refinements.some(({ tool }) => tool === "draft_plan" || tool === "draft_specification"),
      );
    }

    return {
      cache,
      cacheTtlMs,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      turns: turn,
      requests: requests.length,
      requestBytes: input,
      responsePayloadBytes: output,
      estimatedInputTokens: Math.ceil(input / 4),
      estimatedOutputTokens: Math.ceil(output / 4),
      transcriptBytes: bytes(transcript),
      peakMessageBytes,
      peakEditArgumentBytes,
      writeArgumentBytes: requests.reduce((sum, row) => sum + row.writeArgumentBytes, 0),
      turnWallMs: wallMs,
      compactionWallMs,
      perRequest: requests,
    };
  } finally {
    await server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}

const { values } = parseArgs({
  options: { structured: { type: "boolean" }, "structured-baseline": { type: "boolean" } },
});
if (values["structured-baseline"] === true) {
  const full = [];
  for (const cache of ["warm", "expired"] as const) {
    full.push(await benchmark(cache, "full"));
  }
  console.log(
    JSON.stringify(
      { workload: "morris-refinement-v1", path: "structured-baseline", full },
      null,
      2,
    ),
  );
} else if (values.structured === true) {
  const results = [];
  for (const cache of ["warm", "expired"] as const) {
    const full = await benchmark(cache, "full");
    const incremental = await benchmark(cache, "incremental");
    assert.equal(incremental.turns, full.turns);
    assert(
      incremental.writeArgumentBytes < full.writeArgumentBytes,
      `${cache}: expected smaller write arguments`,
    );
    results.push({ full, incremental });
  }
  console.log(
    JSON.stringify({ workload: "morris-refinement-v1", path: "structured", results }, null, 2),
  );
} else {
  const warm = await benchmark("warm");
  const expired = await benchmark("expired");
  console.log(
    JSON.stringify(
      { workload: "morris-refinement-v1", path: "legacy-markdown", warm, expired },
      null,
      2,
    ),
  );
}
