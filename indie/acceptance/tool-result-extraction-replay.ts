// Portable execution replay: actual local Bash and generated JavaScript, modeled request
// envelopes. This does not start Pi and must never be reported as native provider traffic.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareMatched,
  historicalQueryPrompt,
  Measurement,
  modes,
  prompt,
  recallPrompt,
  scenarios,
  ScriptedWorkload,
  type Call,
  type Message,
  type Mode,
  type Scenario,
} from "./tool-result-workload.ts";

const entryId = "fixture-entry";
const recovery = "studio_recover_tool_output";
const pageLength = 16_000;

// Model the merged thresholds and cursor semantics, not Pi's serialization or caching.
function preview(text: string): string {
  const data = Buffer.from(text);
  assert(data.length > 16_384);
  const continuation = (index: number) => ((data[index] ?? 0) & 0xc0) === 0x80;
  let head = 1_024;
  let tail = data.length - 4_096;
  while (continuation(head)) {
    head--;
  }
  while (continuation(tail)) {
    tail++;
  }
  const reference = `[Shell output shortened. To retrieve the exact retained output, call ${recovery} with entryId ${entryId}. For targeted facts, use tools.studio_read_retained_output inside codemode with that entryId and print only the evidence needed.]`;
  return [data.subarray(0, head).toString(), reference, data.subarray(tail).toString()].join("\n");
}

function page(text: string, cursor: number): string {
  let end = Math.min(cursor + pageLength, text.length);
  const boundary = text.charCodeAt(end);
  if (boundary >= 0xdc00 && boundary <= 0xdfff) {
    end--;
  }

  return (
    text.slice(cursor, end) + (end < text.length ? `\nContinue with cursor ${String(end)}.` : "")
  );
}

function execute(call: Call, cwd: string, retained: string | undefined): string {
  if (call.name === "bash") {
    assert(typeof call.args["command"] === "string");
    return execFileSync("bash", ["-c", call.args["command"]], { cwd, encoding: "utf8" });
  }

  if (call.name === recovery) {
    assert.equal(call.args["entryId"], entryId);
    assert(typeof call.args["cursor"] === "number" && retained !== undefined);
    return page(retained, call.args["cursor"]);
  }

  assert.equal(call.name, "codemode");
  assert(typeof call.args["code"] === "string");
  // Execute the exact generated Code Mode program in a separate local process.
  const program = `import { execFileSync } from "node:child_process";
const tools = {
  bash: async ({command}) => ({output: execFileSync("bash", ["-c", command], {encoding: "utf8"})}),
  studio_read_retained_output: async ({entryId}) => {
    if (entryId !== ${JSON.stringify(entryId)} || ${String(retained === undefined)}) throw Error("No verified retained shell output");
    return {output: ${JSON.stringify(retained ?? "")}};
  }
};
${call.args["code"]}`;
  return execFileSync(process.execPath, ["-e", program], { cwd, encoding: "utf8" });
}

async function run(mode: Mode, scenario: Scenario) {
  const home = await mkdtemp(join(tmpdir(), "studio-extraction-replay-"));
  try {
    const policy = new ScriptedWorkload(mode, scenario);
    const measurement = new Measurement();
    const path = join(home, "staging.log");
    await writeFile(path, policy.expected);
    const messages: Message[] = [
      { role: "system", content: "Studio extraction replay; synthetic request envelope." },
    ];
    const tools = ["bash", "codemode", ...(mode === "full-bash" ? [] : [recovery])].map((name) => ({
      type: "function",
      function: { name, parameters: { type: "object" } },
    }));
    let retained: string | undefined;
    const turn = (question: string) => {
      messages.push({ role: "user", content: question });
      for (let count = 0; count < 12; count++) {
        const projected = messages.map((message) =>
          (mode === "compact-bash" || mode === "retained-query") &&
          message.role === "tool" &&
          message.tool_call_id === "inspect"
            ? { ...message, content: preview(retained ?? "") }
            : message,
        );
        const request = { model: "fixture-replay", tools, messages: projected };
        measurement.observe(JSON.stringify(request), request);
        const action = policy.step(request);
        measurement.observeAction(action);
        if (action.kind === "say") {
          messages.push({ role: "assistant", content: action.content });
          return;
        }

        const result = execute(action, home, retained);
        if (action.name === "bash") {
          retained = result;
        }

        const functionCall = { name: action.name, arguments: JSON.stringify(action.args) };
        messages.push({
          role: "assistant",
          tool_calls: [{ id: action.id, function: functionCall }],
        });
        messages.push({ role: "tool", tool_call_id: action.id, content: result });
      }
      assert.fail("Replay exceeded request budget");
    };
    turn(prompt(scenario));
    if (scenario === "historical" || scenario === "historical-query") {
      if (mode === "code-mode" || mode === "filtered-bash") {
        assert.equal(await readFile(join(home, "retained.log"), "utf8"), policy.expected);
      } else {
        assert.equal(retained, policy.expected);
      }

      await writeFile(path, "Replaced after the original run.\n");
      turn(scenario === "historical" ? recallPrompt : historicalQueryPrompt);
    }

    assert.equal(
      policy.answers.length,
      scenario === "historical" || scenario === "historical-query" ? 2 : 1,
    );

    return {
      scenario,
      mode,
      sourceBytes: Buffer.byteLength(policy.expected),
      acceptedAnswers: policy.answers,
      ...measurement.report(),
    };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const results = [];
for (const scenario of scenarios) {
  for (const mode of modes) {
    results.push(await run(mode, scenario));
  }
}
console.log(
  JSON.stringify(
    {
      measurement: "portable-replay-modeled-json-request-bytes",
      providerUsage: null,
      comparison: compareMatched(results),
      results,
    },
    null,
    2,
  ),
);
