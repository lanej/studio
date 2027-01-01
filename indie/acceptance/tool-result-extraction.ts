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
  historicalQueryPrompt,
  Measurement,
  messageText,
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
  let probing = false;
  const rejected = "STUDIO_INVALID_RETAINED_ID_REJECTED";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(http) {
      try {
        const raw = await http.text();
        const request = completionSchema.parse(JSON.parse(raw));
        assert(
          !JSON.stringify(request.tools).includes("studio_read_retained_output"),
          "Retained shell queries must not change the outgoing tool declarations",
        );
        if (probing) {
          const last = request.messages.at(-1);
          assert(last !== undefined);
          if (last.role === "user") {
            assert(request.tools?.some(({ function: fn }) => fn.name === "tool_search") === true);

            return complete(
              tool(
                "tool_search",
                { query: "studio_read_retained_output", limit: 1 },
                "search-retained",
              ),
              request.model,
              "tool_calls",
            );
          }

          if (last.tool_call_id === "search-retained") {
            assert.match(messageText(last), /studio_read_retained_output/u);

            return complete(
              tool(
                "codemode",
                {
                  code: 'await tools.studio_read_retained_output({entryId: "not-a-retained-entry"});',
                },
                "invalid-retained",
              ),
              request.model,
              "tool_calls",
            );
          }

          assert.equal(last.tool_call_id, "invalid-retained");
          assert.match(messageText(last), /No verified retained shell output for this entry/u);
          assert(!messageText(last).includes(policy.expected));
          return complete({ role: "assistant", content: rejected }, request.model);
        }

        if (
          measurement.requests === 0 ||
          mode === "full-bash" ||
          mode === "filtered-bash" ||
          mode === "code-mode"
        ) {
          assert(
            !raw.includes("studio_read_retained_output"),
            "Retained-output query declared without a shell receipt",
          );
        }

        measurement.observe(raw, request);
        assert(measurement.requests <= 12, "Unexpected request loop");
        const action = policy.step(request);
        measurement.observeAction(action);
        if (action.kind === "say") {
          return complete({ role: "assistant", content: action.content }, request.model);
        }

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
    await writeJson(join(agent, "settings.json"), {
      compaction: { enabled: false },
      cacheWarming: "off",
    });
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
        await terminal.contains(
          answerIndex === 0 ? "Prepare the staging checks." : "STUDIO_ACCEPTED",
        );
        await terminal.send(`${question}\r`);
        await terminal.wait(
          async () => {
            if (errors.length > 0) {
              throw new Error("Fixture provider rejected a request", { cause: errors[0] });
            }

            const answer = policy.answers[answerIndex];

            return (
              answer !== undefined &&
              (await readFile(session, "utf8")).includes(JSON.stringify(answer))
            );
          },
          `${scenario} ${mode} accepted answer ${String(answerIndex + 1)}`,
          30_000,
        );
      } finally {
        await terminal.close();
      }
    };
    await turn(prompt(scenario), 0);
    if (scenario === "historical" || scenario === "historical-query") {
      if (mode === "code-mode" || mode === "filtered-bash") {
        assert.equal(await readFile(join(project, "retained.log"), "utf8"), policy.expected);
      } else {
        const history = await readFile(session, "utf8");
        assert(
          history.includes(JSON.stringify(policy.expected)),
          "Original Bash result absent from persisted session",
        );
      }

      await writeFile(path, "Replaced after the original run.\n");
      await turn(scenario === "historical" ? recallPrompt : historicalQueryPrompt, 1);
    }

    assert.equal(
      policy.answers.length,
      scenario === "historical" || scenario === "historical-query" ? 2 : 1,
    );
    if (mode === "retained-query" && scenario === "historical-query") {
      probing = true;
      const terminal = new PiTerminal({ project, env, session, args: ["--tools", "+tool_search"] });
      try {
        await terminal.contains("STUDIO_ACCEPTED");
        await terminal.send("Try a nonexistent retained output reference.\r");
        await terminal.wait(
          async () => {
            if (errors.length > 0) {
              throw new Error("Fixture provider rejected an authorization probe", {
                cause: errors[0],
              });
            }

            return (await readFile(session, "utf8")).includes(JSON.stringify(rejected));
          },
          "invalid retained output ID rejected through Code Mode",
          30_000,
        );
      } finally {
        await terminal.close();
      }
    }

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
