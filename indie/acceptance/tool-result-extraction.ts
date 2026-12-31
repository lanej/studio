import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  complete,
  completionSchema,
  fixtureHome,
  PiTerminal,
  seedSession,
  temporary,
  tool,
  writeJson,
} from "./pi-terminal-fixture.ts";
import {
  compareMatched,
  Measurement,
  modes,
  prompt,
  recallPrompt,
  scenarios,
  ScriptedWorkload,
  type Mode,
  type Scenario,
} from "./tool-result-workload.ts";

async function run(mode: Mode, scenario: Scenario) {
  const home = await temporary("studio-extraction-");
  const policy = new ScriptedWorkload(mode, scenario);
  const measurement = new Measurement();
  const errors: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(http) {
      try {
        const raw = await http.text();
        const request = completionSchema.parse(JSON.parse(raw));
        measurement.observe(raw, request);
        assert(measurement.requests <= 12, "Unexpected request loop");
        const action = policy.step(request);
        measurement.observeAction(action);
        if (action.kind === "say") return complete({ role: "assistant", content: action.content }, request.model);
        return complete(tool(action.name, action.args, action.id), request.model, "tool_calls");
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
        lead: { tools: { web_access: false, compact_shell_results: mode !== "full-bash" } },
      },
    });
    env["TMPDIR"] = home;
    await writeJson(join(agent, "settings.json"), { compaction: { enabled: false }, cacheWarming: "off" });
    const path = join(project, "staging.log");
    await writeFile(path, policy.expected);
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
    const turn = async (question: string, answerIndex: number) => {
      const terminal = new PiTerminal({ project, env, session });
      try {
        await terminal.contains(answerIndex === 0 ? "Prepare the staging checks." : "STUDIO_ACCEPTED");
        await terminal.send(`${question}\r`);
        await terminal.wait(
          async () => {
            if (errors.length > 0) throw new Error("Fixture provider rejected a request", { cause: errors[0] });
            const answer = policy.answers[answerIndex];
            return answer !== undefined && (await readFile(session, "utf8")).includes(JSON.stringify(answer));
          },
          `${scenario} ${mode} accepted answer ${String(answerIndex + 1)}`,
          30_000,
        );
      } finally {
        await terminal.close();
      }
    };
    await turn(prompt(scenario), 0);
    if (scenario === "historical") {
      if (mode === "code-mode") assert.equal(await readFile(join(project, "retained.log"), "utf8"), policy.expected);
      else {
        const history = await readFile(session, "utf8");
        assert(history.includes(JSON.stringify(policy.expected)), "Original Bash result absent from persisted session");
      }
      await writeFile(path, "Replaced after the original run.\n");
      await turn(recallPrompt, 1);
    }
    assert.equal(policy.answers.length, scenario === "historical" ? 2 : 1);
    return {
      scenario,
      mode,
      acceptedAnswers: policy.answers,
      sourceBytes: Buffer.byteLength(policy.expected),
      ...measurement.report(),
    };
  } finally {
    await server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}

const results = [];
for (const scenario of scenarios) {
  for (const mode of modes) {
    const result = await run(mode, scenario);
    results.push(result);
  }
}

console.log(
  JSON.stringify(
    {
      measurement: "native-loopback-serialized-request-bytes",
      providerUsage: null,
      comparison: compareMatched(results),
      results,
    },
    null,
    2,
  ),
);
