import assert from "node:assert/strict";
import { createHash } from "node:crypto";

// Shared, unchanged December 30 fixture generator.
export const stagingLog = (shard: number) =>
  `Shard ${String(shard)} started\n` +
  Array.from(
    { length: 310 },
    (_, index) =>
      `${String(index)} receipt staging event in shard ${String(shard)}. Output includes order and outcome for audit.\n`,
  ).join("") +
  `Receipt shard ${String(shard)} passed 🧪\n`;

export const modes = [
  "full-bash",
  "compact-bash",
  "code-mode",
  "filtered-bash",
  "retained-query",
] as const;

export type Mode = (typeof modes)[number];

export const scenarios = ["boundary", "interior", "historical", "historical-query"] as const;

export type Scenario = (typeof scenarios)[number];

const failures = [
  "90 RETRY_FAILED receipt=red-17 reason=duplicate 🧪",
  '190 RETRY_FAILED receipt=blue-42 reason="timeout"',
  "305 RETRY_FAILED receipt=green-99 reason=expired",
];
const recoveryTool = "studio_recover_tool_output";
const retainedTool = "studio_read_retained_output";
const initialId = "inspect";
const marker = "STUDIO_EXTRACT ";
const accepted = "STUDIO_ACCEPTED ";
const pageLength = 16_000;
const bytes = (value: string) => Buffer.byteLength(value);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function source(scenario: Scenario): string {
  if (scenario !== "interior" && scenario !== "historical-query") {
    return stagingLog(1);
  }

  const base = stagingLog(2);
  const lines = base.split("\n");
  for (const [index, event] of [90, 190, 305].entries()) {
    const failure = failures[index];
    assert(failure !== undefined);
    lines[event + 1] = failure;
  }
  // A near match must not be mistaken for a failure.
  lines[151] = "150 RETRY_FAILED_BUT_RECOVERED receipt=decoy";
  return lines.join("\n");
}

export function prompt(scenario: Scenario): string {
  if (scenario === "interior") {
    return "Inspect the entire staging log. Report every RETRY_FAILED event as an exact line, in order, and the total number. Exclude recovered events.";
  }

  return "Inspect the staging log. Report the exact opening and final receipt lines.";
}

export const historicalQueryPrompt =
  "The staging log has been replaced. Report every original RETRY_FAILED event as an exact line, in order, and the total number. Exclude recovered events.";

export const recallPrompt =
  "The staging log has been replaced. Retrieve the exact original log from the previous inspection, including every byte, and report its byte length and SHA-256.";

function boundary(text: string) {
  return {
    opening: /^Shard \d+ started$/mu.exec(text)?.[0],
    receipt: /^Receipt shard \d+ passed 🧪$/mu.exec(text)?.[0],
  };
}

function interior(text: string) {
  const lines = text.match(/^\d+ RETRY_FAILED .+$/gmu) ?? [];
  return { count: lines.length, lines };
}

function oracle(scenario: Scenario) {
  if (scenario === "interior") {
    return { count: 3, lines: failures };
  }

  const shard = scenario === "historical-query" ? 2 : 1;

  return {
    opening: `Shard ${String(shard)} started`,
    receipt: `Receipt shard ${String(shard)} passed 🧪`,
  };
}

export type Message = {
  role: string;
  content?: string | { text?: string | undefined }[] | null | undefined;
  tool_call_id?: string | undefined;
  tool_calls?: { id: string; function: { name: string } }[] | undefined;
};

export type Request = {
  messages: Message[];
  tools?: { function: { name: string } }[] | undefined;
};

export function messageText(message: Message): string {
  return Array.isArray(message.content)
    ? message.content.map((part) => part.text ?? "").join("")
    : (message.content ?? "");
}

export type Call = { kind: "call"; name: string; args: Record<string, unknown>; id: string };

export type Action = Call | { kind: "say"; content: string };

type ResultBytes = { introduced: number; replayed: number };

export class Measurement {
  requests = 0;
  cumulativeRequestBytes = 0;
  peakRequestBytes = 0;
  recoveryCalls = 0;
  toolCalls = 0;
  scriptedBashCalls = 0;
  retainedQueryCalls = 0;
  toolArgumentBytes = 0;
  readonly byTool = new Map<string, ResultBytes>();
  readonly #seen = new Set<string>();

  observe(raw: string, request: Request) {
    this.requests++;
    this.cumulativeRequestBytes += bytes(raw);
    this.peakRequestBytes = Math.max(this.peakRequestBytes, bytes(raw));
    const callNames = new Map(
      request.messages.flatMap((message) =>
        (message.tool_calls ?? []).map((call) => [call.id, call.function.name] as const),
      ),
    );
    for (const message of request.messages) {
      if (message.role !== "tool" || message.tool_call_id === undefined) {
        continue;
      }

      const name = callNames.get(message.tool_call_id);
      assert(name !== undefined, "Missing call for tool result");
      const totals = this.byTool.get(name) ?? { introduced: 0, replayed: 0 };
      totals[this.#seen.has(message.tool_call_id) ? "replayed" : "introduced"] += bytes(
        messageText(message),
      );
      this.#seen.add(message.tool_call_id);
      this.byTool.set(name, totals);
    }
  }

  observeAction(action: Action) {
    if (action.kind !== "call") {
      return;
    }

    this.toolCalls++;
    if (
      action.name === "codemode" &&
      typeof action.args["code"] === "string" &&
      action.args["code"].includes(`tools.${retainedTool}(`)
    ) {
      this.retainedQueryCalls++;
    } else if (action.name === "bash" || action.name === "codemode") {
      this.scriptedBashCalls++;
    }

    this.toolArgumentBytes += bytes(JSON.stringify(action.args));
    if (action.id.startsWith("recover-")) {
      this.recoveryCalls++;
    }
  }

  report() {
    return {
      requests: this.requests,
      cumulativeRequestBytes: this.cumulativeRequestBytes,
      peakRequestBytes: this.peakRequestBytes,
      toolCalls: this.toolCalls,
      scriptedBashCalls: this.scriptedBashCalls,
      toolArgumentBytes: this.toolArgumentBytes,
      recoveryCalls: this.recoveryCalls,
      retainedQueryCalls: this.retainedQueryCalls,
      resultBytesByTool: Object.fromEntries(this.byTool),
    };
  }
}

function codeSource(command: string, entryId?: string): string {
  if (entryId !== undefined) {
    return `await tools.${retainedTool}({entryId: ${JSON.stringify(entryId)}})`;
  }

  return `await tools.bash({command: ${JSON.stringify(command)}, output_mode: "pipe"})`;
}

function extractionCode(scenario: Scenario, entryId?: string, history = false): string {
  let command = "cat staging.log";
  if (history) {
    command = "cat retained.log";
  } else if (scenario === "historical" || scenario === "historical-query") {
    command = "cp -- staging.log retained.log && cat retained.log";
  }

  const expression =
    scenario === "interior" || history
      ? "const lines = text.match(/^\\d+ RETRY_FAILED .+$/gmu) ?? []; const facts = {count: lines.length, lines};"
      : "const facts = {opening: /^Shard \\d+ started$/mu.exec(text)?.[0], receipt: /^Receipt shard \\d+ passed 🧪$/mu.exec(text)?.[0]};";
  return `const result = ${codeSource(command, entryId)}; const text = result.output; ${expression} console.log(${JSON.stringify(marker)} + JSON.stringify({facts, length: text.length}));`;
}

function historicalCode(cursor: number, entryId?: string): string {
  return `const result = ${codeSource("cat retained.log", entryId)}; const text = result.output; const start = ${String(cursor)}; let end = Math.min(start + ${String(pageLength)}, text.length); const boundary = text.charCodeAt(end); if (boundary >= 0xdc00 && boundary <= 0xdfff) end--; console.log(${JSON.stringify(marker)} + JSON.stringify({page: text.slice(start, end), nextCursor: end < text.length ? end : null}));`;
}

function filteredCommand(scenario: Scenario, historicalQuery = false): string {
  const path = historicalQuery ? "retained.log" : "staging.log";
  if (scenario === "interior" || historicalQuery) {
    return `grep -E '^[0-9]+ RETRY_FAILED ' ${path}`;
  }

  const filter = "head -n 1 staging.log && tail -n 1 staging.log";
  if (scenario === "historical" || scenario === "historical-query") {
    return `cp -- staging.log retained.log && ${filter}`;
  }

  return filter;
}

function extracted(text: string): unknown {
  const at = text.indexOf(marker);
  assert(at >= 0, "Missing Code Mode extraction record");
  const line = text.slice(at + marker.length).split("\n")[0];
  assert(line !== undefined);
  return JSON.parse(line);
}

function record(value: unknown): Record<string, unknown> {
  assert(typeof value === "object" && value !== null && !Array.isArray(value));
  const entries: [string, unknown][] = Object.entries(value);
  return Object.fromEntries(entries);
}

// Every accepted answer is constructed from model-visible messages, not the oracle.
export class ScriptedWorkload {
  readonly expected: string;
  readonly answers: string[] = [];
  readonly #scenario: Scenario;
  readonly #mode: Mode;
  #entryId: string | undefined;
  #pages = "";
  #recoveryCalls = 0;
  #lastCursor = -1;

  constructor(mode: Mode, scenario: Scenario) {
    this.#mode = mode;
    this.#scenario = scenario;
    this.expected = source(scenario);
  }

  private call(request: Request, name: string, args: Record<string, unknown>, id: string): Call {
    assert(
      request.tools?.some(({ function: fn }) => fn.name === name) === true,
      `Missing tool ${name}`,
    );
    return { kind: "call", name, args, id };
  }

  private accept(facts: unknown, expected: unknown): Action {
    assert.deepEqual(facts, expected, "Incorrect or incomplete accepted facts");
    const content = accepted + JSON.stringify(facts);
    this.answers.push(content);
    return { kind: "say", content };
  }

  private resetRecovery() {
    this.#pages = "";
    this.#recoveryCalls = 0;
    this.#lastCursor = -1;
    this.#entryId = undefined;
  }

  private recover(request: Request, cursor: number): Call {
    assert(
      cursor > this.#lastCursor && cursor < this.expected.length,
      "Recovery cursor made no progress",
    );
    this.#lastCursor = cursor;
    assert(++this.#recoveryCalls <= Math.ceil(this.expected.length / pageLength) + 1);
    const id = `recover-${String(this.#recoveryCalls)}`;
    if (this.#mode === "code-mode" || this.#mode === "retained-query") {
      return this.call(request, "codemode", { code: historicalCode(cursor, this.#entryId) }, id);
    }

    if (this.#mode === "filtered-bash") {
      // The fixture's fixed line lengths keep each page below the compaction threshold.
      const command = cursor === 0 ? "head -n 150 retained.log" : "tail -n +151 retained.log";
      return this.call(request, "bash", { command, output_mode: "pipe" }, id);
    }

    assert(this.#entryId !== undefined);
    return this.call(request, recoveryTool, { entryId: this.#entryId, cursor }, id);
  }

  private collect(request: Request, text: string, historical: boolean): Action {
    let page: string;
    let next: number | undefined;
    if (this.#mode === "filtered-bash") {
      page = text;
      next = this.#pages.length === 0 ? page.length : undefined;
    } else if (this.#mode === "code-mode" || this.#mode === "retained-query") {
      const value = record(extracted(text));
      assert(typeof value["page"] === "string");
      page = value["page"];
      const cursor = value["nextCursor"];
      assert(cursor === null || (typeof cursor === "number" && Number.isSafeInteger(cursor)));
      next = cursor === null ? undefined : cursor;
    } else {
      const continuation = /\nContinue with cursor (\d+)\.$/u.exec(text);
      page = continuation === null ? text : text.slice(0, continuation.index);
      next = continuation === null ? undefined : Number(continuation[1]);
    }

    assert(page.length > 0);
    this.#pages += page;
    if (next !== undefined) {
      assert.equal(next, this.#pages.length);
      return this.recover(request, next);
    }

    assert.equal(this.#pages, this.expected, "Exact retained log differs from the original");

    return historical
      ? this.accept(
          { bytes: bytes(this.#pages), sha256: digest(this.#pages) },
          this.historicalOracle(),
        )
      : this.accept(interior(this.#pages), oracle("interior"));
  }

  private historicalOracle() {
    return { bytes: bytes(this.expected), sha256: digest(this.expected) };
  }

  private beginRecovery(request: Request, text: string): Call {
    this.resetRecovery();
    if (this.#mode !== "code-mode" && this.#mode !== "filtered-bash") {
      this.#entryId = /entryId ([\w-]+)/u.exec(text)?.[1];
      assert(this.#entryId !== undefined, "Missing retained output reference");
    }

    return this.recover(request, 0);
  }

  private query(request: Request, text: string, historical: boolean): Call {
    const entryId = /entryId ([\w-]+)/u.exec(text)?.[1];
    assert(entryId !== undefined, "Missing verified output reference");

    return this.call(
      request,
      "codemode",
      { code: extractionCode("interior", entryId, historical) },
      "query",
    );
  }

  step(request: Request): Action {
    const last = request.messages.at(-1);
    assert(last !== undefined);
    const user = request.messages.findLast((message) => message.role === "user");
    assert(user !== undefined);
    const historical = messageText(user) === recallPrompt;
    const historicalQuery = messageText(user) === historicalQueryPrompt;
    assert(
      request.tools?.some(({ function: fn }) => fn.name === retainedTool) !== true,
      "Retained reader must be Code Mode only",
    );
    if (last.role === "tool" && last.tool_call_id === "query") {
      const text = messageText(last);
      assert(bytes(text) < 1_024, "Query exposed more than the requested factual record");
      assert(!text.includes(this.expected), "Query leaked the full underlying log");
      const value = record(extracted(text));
      assert.equal(
        value["length"],
        this.expected.length,
        "Retained reader did not receive complete output",
      );
      return this.accept(value["facts"], oracle("interior"));
    }

    if (last.role === "tool" && last.tool_call_id === "filtered-query") {
      return this.accept(interior(messageText(last)), oracle("interior"));
    }

    if (last.role === "tool" && last.tool_call_id?.startsWith("recover-") === true) {
      return this.collect(request, messageText(last), historical);
    }

    if (historical || historicalQuery) {
      assert.equal(this.#scenario, historical ? "historical" : "historical-query");
      assert.equal(last.role, "user");
      const original = request.messages.find(({ tool_call_id }) => tool_call_id === initialId);
      assert(original !== undefined);
      const text = messageText(original);
      if (historicalQuery && (this.#mode === "compact-bash" || this.#mode === "retained-query")) {
        assert.equal(
          interior(text).count,
          1,
          "The historical preview must hide two original findings",
        );
      }

      if (this.#mode === "full-bash") {
        assert.equal(text, this.expected, "Full historical result changed");

        return historical
          ? this.accept({ bytes: bytes(text), sha256: digest(text) }, this.historicalOracle())
          : this.accept(interior(text), oracle("interior"));
      }

      if (historicalQuery) {
        if (this.#mode === "retained-query") {
          return this.query(request, text, true);
        }

        if (this.#mode === "code-mode") {
          return this.call(
            request,
            "codemode",
            { code: extractionCode(this.#scenario, undefined, true) },
            "query",
          );
        }

        if (this.#mode === "filtered-bash") {
          return this.call(
            request,
            "bash",
            { command: filteredCommand(this.#scenario, true), output_mode: "pipe" },
            "filtered-query",
          );
        }
      }

      return this.beginRecovery(request, text);
    }

    assert.equal(messageText(user), prompt(this.#scenario));
    if (last.role === "user") {
      if (this.#mode === "code-mode") {
        return this.call(request, "codemode", { code: extractionCode(this.#scenario) }, initialId);
      }

      const command =
        this.#mode === "filtered-bash" ? filteredCommand(this.#scenario) : "cat staging.log";
      return this.call(request, "bash", { command, output_mode: "pipe" }, initialId);
    }

    assert.equal(last.role, "tool");
    assert.equal(last.tool_call_id, initialId);
    const text = messageText(last);
    if (this.#mode === "code-mode") {
      assert(bytes(text) < 1_024, "Code Mode exposed more than the factual record");
      const value = record(extracted(text));
      assert.equal(
        value["length"],
        this.expected.length,
        "Code Mode did not receive the complete log",
      );
      return this.accept(value["facts"], oracle(this.#scenario));
    }

    if (this.#mode === "compact-bash" || this.#mode === "retained-query") {
      assert.match(text, /Shell output shortened/u);
      assert(text.includes(retainedTool), "Preview must explain the retained query interface");
      if (this.#scenario === "interior") {
        // Counting only the preview gives one result, not all three.
        assert.equal(interior(text).count, 1);
        assert.notDeepEqual(interior(text), oracle(this.#scenario));

        return this.#mode === "retained-query"
          ? this.query(request, text, false)
          : this.beginRecovery(request, text);
      }
    } else if (this.#mode === "full-bash") {
      assert.equal(text, this.expected);
    }

    const facts = this.#scenario === "interior" ? interior(text) : boundary(text);
    return this.accept(facts, oracle(this.#scenario));
  }
}

type MeasuredCase = ReturnType<Measurement["report"]> & {
  scenario: Scenario;
  mode: Mode;
  acceptedAnswers: string[];
};

export function compareMatched(results: readonly MeasuredCase[]) {
  return scenarios.flatMap((scenario) => {
    const cases = results.filter((result) => result.scenario === scenario);
    assert.equal(cases.length, modes.length);
    const baseline = cases.find((result) => result.mode === "full-bash");
    assert(baseline !== undefined);

    return modes.map((mode) => {
      const result = cases.find((item) => item.mode === mode);
      assert(result !== undefined);
      assert.deepEqual(result.acceptedAnswers, baseline.acceptedAnswers);
      const change = (value: number, reference: number) =>
        Math.round((value / reference - 1) * 1_000) / 10;

      return {
        scenario,
        mode,
        accepted: true,
        acceptedTasks: result.acceptedAnswers.length,
        requestDelta: result.requests - baseline.requests,
        recoveryCallDelta: result.recoveryCalls - baseline.recoveryCalls,
        retainedQueryCalls: result.retainedQueryCalls,
        cumulativeRequestByteChangePct: change(
          result.cumulativeRequestBytes,
          baseline.cumulativeRequestBytes,
        ),
        peakRequestByteChangePct: change(result.peakRequestBytes, baseline.peakRequestBytes),
      };
    });
  });
}
