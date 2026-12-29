import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { continueDiscovery } from "../discovery/interrogation-continuation.ts";
import { documentRevision, READ_TOOL } from "./socrates_fixture.ts";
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
const wireContext = z.object({ messages: z.array(z.unknown()), tools: z.array(z.unknown()).optional() });

type Call = { name: string; input: object; receipt: RegExp };
type Revisions = { expectedRevision?: string | undefined; planRevision?: string | undefined };

function revisions(result: string): Revisions {
  return {
    expectedRevision: documentRevision(result, "specification"),
    planRevision: documentRevision(result, "plan"),
  };
}

async function benchmark(cache: "warm" | "expired") {
  let current: RefinementTurn = { prompt: "Begin Morris discovery." };
  let calls: Call[] = [];
  let sent = 0;
  let responseText = "";
  let held: Revisions | undefined;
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
    input: { path: path(file), reason: current.prompt, edits: [{ oldText: before, newText: after }] },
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
            writeArgumentBytes: call && (call.name === "write" || call.name === "edit") ? argumentBytes : 0,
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
          for (const fact of facts) summarized.add(fact);
          return respond(facts.length > 0 ? facts.join(" ") : "No further decision evidence in this segment.");
        }
        const last = request.messages.at(-1);
        assert(last !== undefined);
        if (last.role === "user" && messageText(last).startsWith(continueDiscovery)) return respond(responseText);
        if (sent === 0) {
          const user = request.messages.findLast((message) => message.role === "user");
          assert(user !== undefined);
          assert(messageText(user).includes(current.prompt), messageText(user));
          for (const item of current.evidence ?? []) {
            assert(
              request.messages.some((message) => messageText(message).includes(item)),
              `Missing context: ${item}`,
            );
          }
          if (turn === 1) {
            const prompt = request.messages
              .filter((message) => message.role === "system")
              .map(messageText)
              .join("\n");
            draftDirectory = /private discovery directory: ([^\n]+?)\. Read existing files/u.exec(prompt)?.[1];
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
          } else if (current.amendments || current.holdRevision === true) {
            calls = [{ name: READ_TOOL, input: {}, receipt: /"revision"/u }];
          } else if (current.prompt === stale) {
            assert(held?.planRevision !== undefined);
            calls = [{ name: validate, input: held, receipt: /The Studio document changed after the agent read it/u }];
          }
        } else {
          const previous = calls[sent - 1];
          assert(previous !== undefined);
          assert.equal(last.tool_call_id, `refinement-${String(turn)}-${String(sent)}`);
          assert.match(messageText(last), previous.receipt, `Turn ${String(turn)} ${previous.name}`);
          if (previous.name === READ_TOOL) {
            const activeRevision = revisions(messageText(last));
            assert(activeRevision.expectedRevision !== undefined && activeRevision.planRevision !== undefined);
            if (current.amendments) {
              calls.push(...current.amendments.map(edited), {
                name: validate,
                input: activeRevision,
                receipt: /Validated spec\.md and plan\.md/u,
              });
            } else held = activeRevision;
          }
          if (current.prompt === stale) assert.doesNotMatch(messageText(last), /Validated spec\.md/u);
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
    await writeJson(settingsPath, { ...settings, compaction: { enabled: false, keepRecentTokens: 750 } });
    const session = (
      await seedSession(
        `
import { SessionManager } from '@earendil-works/pi-coding-agent';
const session = SessionManager.create(process.argv[1]);
session.appendMessage({ role: 'user', content: 'Plan staging upload recovery. Discussion and review only.', timestamp: Date.now() });
console.log(session.getSessionFile());
`,
        env,
        [project],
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
      await terminal.wait(() => {
        if (errors.length > 0) throw new Error(`Provider failed on turn ${String(turn)}`, { cause: errors[0] });
        return terminal.text().includes(marker);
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
            specification: z.object({ markdown: z.unknown(), draft: z.unknown(), status: z.string() }),
          })
          .parse(JSON.parse(record)),
      );
    let terminal = new PiTerminal({ project, env, session });
    try {
      await terminal.contains("Plan staging upload recovery");
      await runTurn(terminal, current, "/morris Staging upload recovery");
      for (const step of beforeCompaction) await runTurn(terminal, step);

      const source = await readFile(path(operatorEdit.file), "utf8");
      assert(source.includes(operatorEdit.before));
      const operatorSource = source.replace(operatorEdit.before, operatorEdit.after);
      await writeFile(path(operatorEdit.file), operatorSource);
      await terminal.send("/morris-validate\r");
      const validatedPlan = JSON.stringify(operatorSource);
      await terminal.wait(
        () => records().some(({ record }) => record.includes(validatedPlan)),
        "Operator validation did not save the revised plan",
      );
      const beforeStale = draftState();
      await runTurn(terminal, { prompt: stale });
      assert.deepEqual(draftState(), beforeStale, "Rejected candidate changed the validated artifacts");

      beforeCompact = await readFile(session, "utf8");
      const compactionStarted = performance.now();
      compacting = true;
      await terminal.send("/compact\r");
      await terminal.wait(async () => {
        if (errors.length > 0) throw new Error("Compaction provider failed", { cause: errors[0] });
        return (await readFile(session, "utf8")).includes('"type":"compaction"');
      }, "Pi did not persist a native compaction entry");
      compacting = false;
      compactionWallMs = performance.now() - compactionStarted;
      assert.deepEqual(summarized, new Set(summaryFacts), "Compaction must receive the decision evidence");
      await terminal.close();

      terminal = new PiTerminal({ project, env, session });
      await terminal.contains("Compacted from");
      for (const step of afterCompaction) await runTurn(terminal, step);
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

    for (const file of ["spec.md", "plan.md"] as const) {
      assert.equal(await readFile(path(file), "utf8"), finalArtifacts[file], `${file} after resume and review`);
    }
    const rows = records();
    assert.equal(rows.length, 1);
    const accepted = z
      .object({
        approved: z.undefined().optional(),
        handoff: z.undefined().optional(),
        specification: z.object({
          status: z.literal("interrogating"),
          markdown: z.object({ spec: z.string(), plan: z.string() }),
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
    assert.deepEqual(accepted.specification.markdown, {
      spec: finalArtifacts["spec.md"],
      plan: finalArtifacts["plan.md"],
    });
    assert.deepEqual(accepted.specification.draft.blockingQuestions, [question]);
    assert.deepEqual(accepted.specification.draft.decisions, [
      { id: "D1", disposition: "superseded" },
      { id: "D2", disposition: "resolved", supersedes: "D1" },
    ]);
    const runtime = join(state, "runtime.sqlite");
    if (existsSync(runtime)) {
      using runtimeDb = new Database(runtime, { readonly: true });
      assert.equal(runtimeDb.query<{ count: number }, []>("SELECT count(*) AS count FROM records").get()?.count, 0);
    }
    assert.deepEqual(await readdir(project), [".git"]);
    const transcript = await readFile(session, "utf8");
    for (const step of [...beforeCompaction, ...afterCompaction]) assert(transcript.includes(step.prompt), step.prompt);
    assert(transcript.startsWith(beforeCompact), "Compaction and resume must retain the full prior transcript");
    assert.deepEqual(errors, []);

    const input = requests.reduce((sum, row) => sum + row.requestBytes, 0);
    const output = requests.reduce((sum, row) => sum + row.responsePayloadBytes, 0);
    const peakMessageBytes = Math.max(...requests.map((row) => row.messageBytes));
    const refinements = requests.filter(({ turn, kind }) => turn > 1 && kind === "refinement");
    const peakEditArgumentBytes = Math.max(...refinements.map((row) => row.writeArgumentBytes));
    assert(!refinements.some(({ tool }) => tool === "write"), "A localized refinement rewrote an entire file");
    assert(peakEditArgumentBytes <= 1_200, `Localized write argument grew to ${String(peakEditArgumentBytes)} bytes`);
    assert(peakMessageBytes <= 135_000, `Peak provider messages grew to ${String(peakMessageBytes)} bytes`);
    assert(input <= 11_000_000, `Cumulative provider requests grew to ${String(input)} bytes`);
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

const warm = await benchmark("warm");
const expired = await benchmark("expired");
console.log(JSON.stringify({ workload: "morris-refinement-v1", path: "legacy-markdown", warm, expired }, null, 2));
