import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  complete,
  completionSchema,
  fixtureHome,
  messageText,
  PiTerminal,
  seedSession,
  temporary,
  tool,
  writeJson,
} from "./pi-terminal-fixture.ts";

import { stagingLog as log } from "./tool-result-workload.ts";

const verify =
  "Inspect the staging test shards, confirm the receipt check, and identify the failing retry.";
const recall = "Recover the exact receipt log from the previous run after my edit.";
const probe = "Check the native truncation notice from the oversized archive.";
const done = "Receipt check accepted. Retry failure retained.";
const recovered = "Exact historical receipt log recovered.";
const verifiedTruncation = "Native truncation notice retained.";
const recover = "studio_recover_tool_output";
const calls = [
  { tool: "read", args: { path: "acceptance.md" }, expected: /Require one receipt/u },
  {
    tool: "bash",
    args: { command: "cat shard-1.log", output_mode: "pipe" },
    expected: /Receipt shard 1 passed/u,
  },
  {
    tool: "bash",
    args: { command: "cat shard-2.log", output_mode: "pipe" },
    expected: /Receipt shard 2 passed/u,
  },
  {
    tool: "codemode",
    args: {
      code: 'const result = await tools.bash({command: "cat shard-2.log", output_mode: "pipe"}); const log = result.output; console.log("Receipt count: " + (log.match(/Receipt shard 2 passed/g) ?? []).length); console.log("Full log received: " + (log.length > 20000));',
    },
    expected: /Receipt count: 1[\s\S]*Full log received: true/u,
  },
  {
    tool: "bash",
    args: { command: "cat shard-3.log", output_mode: "pipe" },
    expected: /Receipt shard 3 passed/u,
  },
  {
    tool: "bash",
    args: { command: "cat shard-3.log; echo 'Duplicate event'; exit 7", output_mode: "pipe" },
    expected: /Duplicate event[\s\S]*exited with code 7/u,
  },
];
const id = (index: number) => `fixture-${String(index)}`;
const bytes = (value: string) => Buffer.byteLength(value);
const savedResult = z.object({
  type: z.literal("message"),
  message: z.object({
    role: z.literal("toolResult"),
    toolCallId: z.string(),
    content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
  }),
});

async function run(compact: boolean | undefined) {
  const home = await temporary("studio-tool-results-");
  const metrics = new Map<string, { introduced: number; replayed: number }>();
  const seen = new Set<string>();
  const errors: unknown[] = [];
  let requestCount = 0;
  let inputBytes = 0;
  let peakInputBytes = 0;
  let recoveryCalls = 0;
  let original = "";
  let pages = "";
  let recoveryId: string | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(http) {
      try {
        const raw = await http.text();
        requestCount++;
        inputBytes += bytes(raw);
        peakInputBytes = Math.max(peakInputBytes, bytes(raw));
        const request = completionSchema.parse(JSON.parse(raw));
        const observedCalls = new Map(
          request.messages.flatMap((message) =>
            (message.tool_calls ?? []).map((call) => [call.id, call.function.name] as const),
          ),
        );
        for (const message of request.messages) {
          if (message.role !== "tool" || message.tool_call_id === undefined) {
            continue;
          }

          const name = observedCalls.get(message.tool_call_id);
          assert(name !== undefined, "Tool result must retain its call");
          const metric = metrics.get(name) ?? { introduced: 0, replayed: 0 };
          metric[seen.has(message.tool_call_id) ? "replayed" : "introduced"] += bytes(
            messageText(message),
          );
          seen.add(message.tool_call_id);
          metrics.set(name, metric);
        }
        const last = request.messages.at(-1);
        assert(last !== undefined);
        const user = request.messages.findLast((message) => message.role === "user");
        const say = (content: string) => complete({ role: "assistant", content }, request.model);
        const call = (name: string, args: object, callId: string) => {
          assert.equal(
            request.tools?.some(({ function: fn }) => fn.name === name),
            true,
            `Missing tool ${name}`,
          );
          return complete(tool(name, args, callId), request.model, "tool_calls");
        };
        if (user !== undefined && messageText(user) === probe) {
          if (last.role !== "tool") {
            return call("bash", { command: "cat archive.log", output_mode: "pipe" }, "oversized");
          }

          const text = messageText(last);
          assert.match(text, /Full output:/u);
          assert.doesNotMatch(text, /Shell output shortened/u);
          return say(verifiedTruncation);
        }

        if (user !== undefined && messageText(user) === recall) {
          if (last.role === "tool" && last.tool_call_id?.startsWith("recovery-") === true) {
            const [page, cursor] = messageText(last).split(/\n(?=Continue with cursor \d+\.$)/u);
            assert(page !== undefined);
            pages += page;
            if (cursor !== undefined) {
              assert(recoveryId !== undefined);
              const match = /\d+/u.exec(cursor);
              assert(match);

              return call(
                recover,
                { entryId: recoveryId, cursor: Number(match[0]) },
                `recovery-${String(++recoveryCalls)}`,
              );
            }

            assert.equal(pages, original);
            return say(recovered);
          }

          const historical = request.messages.find(({ tool_call_id }) => tool_call_id === id(1));
          assert(historical);
          const text = messageText(historical);
          if (text === original) {
            return say(recovered);
          }

          recoveryId = /entryId ([\w-]+)/u.exec(text)?.[1];
          assert(recoveryId !== undefined, "Shortened output must offer exact recovery");
          return call(recover, { entryId: recoveryId }, `recovery-${String(++recoveryCalls)}`);
        }

        const index =
          last.role === "tool"
            ? calls.findIndex((_, index) => id(index) === last.tool_call_id) + 1
            : 0;
        if (index > 0) {
          const previous = calls[index - 1];
          assert(previous);
          assert.match(messageText(last), previous.expected);
          if (index === calls.length) {
            assert(bytes(messageText(last)) > 20_000, "The failed shell result must stay intact");
          }
        }

        const step = calls[index];
        return step === undefined ? say(done) : call(step.tool, step.args, id(index));
      } catch (error) {
        errors.push(error);
        return new Response(String(error), { status: 400 });
      }
    },
  });
  try {
    assert(server.port !== undefined);
    const { project, env, agent } = await fixtureHome(home, {
      port: server.port,
      config: {
        idleTrim: { enabled: false },
        lead: {
          tools: {
            web_access: false,
            ...(compact === undefined ? {} : { compact_shell_results: compact }),
          },
        },
      },
    });
    env["TMPDIR"] = home;
    await writeJson(join(agent, "settings.json"), {
      compaction: { enabled: false },
      cacheWarming: "off",
    });
    await Promise.all([
      ...[1, 2, 3].map((number) =>
        writeFile(join(project, `shard-${String(number)}.log`), log(number)),
      ),
      writeFile(
        join(project, "acceptance.md"),
        "Require one receipt in staging.\n" + "Keep the existing receipt boundaries.\n".repeat(175),
      ),
    ]);
    const session = (
      await seedSession(
        `import { SessionManager } from "@earendil-works/pi-coding-agent";
const session = SessionManager.create(process.argv[1]);
session.appendMessage({ role: "user", content: "Prepare the staging checks.", timestamp: Date.now() });
console.log(session.getSessionFile());`,
        env,
        [project],
      )
    ).trim();
    const turn = async (prompt: string, marker: string) => {
      const terminal = new PiTerminal({ project, env, session });
      try {
        if (prompt === verify) {
          await terminal.contains("Prepare the staging checks.");
        } else {
          await terminal.contains(prompt === recall ? done : recovered);
        }

        await terminal.send(`${prompt}\r`);
        await terminal.wait(async () => {
          if (errors.length > 0) {
            throw new Error("Fixture provider rejected a request", { cause: errors[0] });
          }

          return (await readFile(session, "utf8")).includes(marker);
        }, marker);
      } finally {
        await terminal.close();
      }
    };
    await turn(verify, done);
    const history = (await readFile(session, "utf8")).trim().split("\n");
    const retained = history.flatMap((line) => {
      const entry = savedResult.safeParse(JSON.parse(line));
      return entry.success && entry.data.message.toolCallId === id(1) ? [entry.data.message] : [];
    });
    assert.equal(
      retained.length,
      1,
      "The saved branch must retain exactly one original shell result",
    );
    const snapshot = retained[0];
    assert(snapshot);
    original = snapshot.content.map(({ text }) => text).join("");
    assert.equal(original, log(1));
    await writeFile(join(project, "shard-1.log"), "Replaced after the original run.\n");
    await turn(recall, recovered);
    if (compact === false) {
      assert.equal(recoveryCalls, 0);
    }

    const measurement = {
      requestCount,
      inputBytes,
      peakInputBytes,
      recoveryCalls,
      byTool: Object.fromEntries([...metrics].map(([name, metric]) => [name, { ...metric }])),
    };
    if (recoveryCalls > 0) {
      await writeFile(join(project, "archive.log"), log(2).repeat(4));
      await turn(probe, verifiedTruncation);
    }

    return measurement;
  } finally {
    await server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}

const baseline = await run(false);
const compact = await run(undefined);
assert(compact.recoveryCalls > 0);
assert(compact.inputBytes < baseline.inputBytes);
console.log(JSON.stringify({ baseline, compact }, null, 2));
