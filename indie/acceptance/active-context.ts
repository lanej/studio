import { Type } from "typebox";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { z } from "zod";
import studio from "../extension.ts";

const provider = "bedrock-mantle";
const modelId = "openai.gpt-6.2-sol";
const contextWindow = 1_000_000;
const pricingTier = 272_000;
const toolSteps = 12;
const instruction = "Retain the accepted parcel ID format throughout this task.";
const summary =
  "Accepted constraint: retain the parcel ID format. Continue with the remaining tool steps.";
const name = "fixture_inspect";
const route = `${provider}/${modelId}`;
const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const rates = { input: 2.2, cacheRead: 0.11, cacheWrite: 2.75, output: 11 };
const requestSchema = z.looseObject({
  input: z.array(z.unknown()),
  tools: z.array(z.looseObject({ name: z.string() })).optional(),
  prompt_cache_key: z.string().optional(),
});

type WireRequest = z.infer<typeof requestSchema>;

function event(type: string, value: object) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
}

function response(body: WireRequest, sequence: number, step: number, compacting: boolean) {
  const toolCall = !compacting && step <= toolSteps;
  const output = compacting
    ? summary
    : "Completed all tool steps with the accepted parcel ID format.";
  const item = toolCall
    ? {
        type: "function_call",
        name,
        call_id: `call_${String(step)}`,
        id: `fc_${String(step)}`,
        arguments: JSON.stringify({ step }),
        status: "completed",
      }
    : {
        type: "message",
        role: "assistant",
        id: `msg_${String(sequence)}`,
        content: [{ type: "output_text", text: output, annotations: [] }],
        status: "completed",
      };
  const inputTokens = Math.ceil(Buffer.byteLength(JSON.stringify(body.input)) / 4);
  const cache =
    toolCall && step === 2
      ? { cache_write_tokens: inputTokens }
      : toolCall && step === 3
        ? { cached_tokens: 0, cache_write_tokens: inputTokens }
        : { cached_tokens: Math.max(0, inputTokens - 32_500) };
  const stream =
    (toolCall
      ? event("response.output_item.added", { output_index: 0, item: { ...item, arguments: "" } }) +
        event("response.function_call_arguments.delta", { output_index: 0, delta: item.arguments })
      : event("response.output_item.added", { output_index: 0, item: { ...item, content: [] } }) +
        event("response.output_text.delta", { output_index: 0, delta: output })) +
    event("response.output_item.done", { output_index: 0, item }) +
    event("response.completed", {
      response: {
        id: `resp_${String(sequence)}`,
        status: "completed",
        output: [item],
        usage: {
          input_tokens: inputTokens,
          input_tokens_details: cache,
          output_tokens: Math.ceil(output.length / 4),
          total_tokens: inputTokens + Math.ceil(output.length / 4),
        },
      },
    });
  return { inputTokens, cache, stream };
}

async function run(treatment: boolean) {
  const cwd = await mkdtemp(join(tmpdir(), "indie-active-context-"));
  const requests: { body: WireRequest; tokens: number; compacting: boolean }[] = [];
  const executed: number[] = [];
  let nextStep = 1;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(http) {
      const body = requestSchema.parse(await http.json());
      const compacting = body.tools?.some((tool) => tool.name === name) !== true;
      const result = response(body, requests.length, nextStep, compacting);
      requests.push({ body, tokens: result.inputTokens, compacting });
      if (!compacting) {
        nextStep++;
      }

      return new Response(result.stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  try {
    const modelsPath = join(cwd, "models.json");
    await writeFile(
      modelsPath,
      JSON.stringify({
        providers: {
          [provider]: {
            baseUrl: `http://127.0.0.1:${String(server.port)}`,
            api: "openai-responses",
            apiKey: "fixture",
            models: [
              {
                id: modelId,
                contextWindow,
                maxTokens: 4096,
                reasoning: false,
                cost: {
                  ...rates,
                  tiers: [
                    {
                      inputTokensAbove: pricingTier,
                      input: 4.4,
                      cacheRead: 0.22,
                      cacheWrite: 5.5,
                      output: 16.5,
                    },
                  ],
                },
              },
            ],
          },
        },
      }),
    );
    const configPath = join(cwd, "studio.toml");
    const reportPath = join(cwd, "trace.json");
    await writeFile(
      configPath,
      `[idleCompaction]\nenabled = false\n[idleTrim]\nenabled = false\n[delegation]\nenabled = false\n[lsp]\nenabled = false\n${treatment ? "[mantleCacheTrace]\nenabled = true\n" : ""}`,
    );
    const generated = treatment
      ? Bun.spawnSync({
          cmd: [process.execPath, "--no-env-file", cli, "config", "--pi-compaction", route],
          cwd,
          env: { ...process.env, PI_CODING_AGENT_DIR: cwd, STUDIO_CONFIG: configPath },
        })
      : undefined;
    if (generated) {
      assert.equal(generated.exitCode, 0, generated.stderr.toString());
      for (const filename of ["settings.json", "auth.json", "models-store.json"]) {
        assert.equal(
          await Bun.file(join(cwd, filename)).exists(),
          false,
          `Generation should not create ${filename}`,
        );
      }
    }

    const settings = z.object({
      compaction: z.object({
        modelOverrides: z.record(z.string(), z.object({ reserveTokens: z.number() })),
      }),
    });
    const override = generated ? settings.parse(JSON.parse(generated.stdout.toString())) : {};
    if (generated) {
      assert.deepEqual(override, {
        compaction: { modelOverrides: { [route]: { reserveTokens: 782_400 } } },
      });
    }

    const modelRuntime = await ModelRuntime.create({
      modelsPath,
      authPath: join(cwd, "auth.json"),
      refreshOnCreate: false,
    });
    const model = modelRuntime.getModel(provider, modelId);
    assert.ok(model);
    const formerConfig = process.env["STUDIO_CONFIG"];
    const formerState = process.env["STUDIO_STATE_DIR"];
    process.env["STUDIO_CONFIG"] = configPath;
    process.env["STUDIO_STATE_DIR"] = join(cwd, "state");
    try {
      const services = await createAgentSessionServices({
        cwd,
        agentDir: cwd,
        modelRuntime,
        settingsManager: SettingsManager.inMemory({
          retry: { enabled: false },
          cacheWarming: "off",
          ...override,
        }),
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          extensionFactories: [
            studio,
            (pi) => {
              pi.registerTool({
                name,
                label: "Inspect",
                description: "Return evidence for the selected step.",
                parameters: Type.Object({ step: Type.Number() }),
                execute(_id, { step }) {
                  executed.push(step);

                  return Promise.resolve({
                    content: [
                      {
                        type: "text",
                        text: `Evidence for step ${String(step)}\n${"ab7 ".repeat(32_000)}`,
                      },
                    ],
                    details: undefined,
                  });
                },
              });
            },
          ],
        },
      });
      const manager = SessionManager.inMemory(cwd);
      const { session } = await createAgentSessionFromServices({
        services,
        model,
        sessionManager: manager,
      });
      try {
        const errors: string[] = [];
        await session.bindExtensions({ mode: "tui", onError: (error) => errors.push(error.error) });
        session.setActiveToolsByName([name]);
        await session.prompt(instruction);
        assert.deepEqual(errors, []);
        assert.deepEqual(
          executed,
          Array.from({ length: toolSteps }, (_, index) => index + 1),
        );
        const assistants = manager
          .getEntries()
          .flatMap((entry) =>
            entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
          );
        assert.equal(assistants.at(-1)?.stopReason, "stop");
        assert.match(JSON.stringify(assistants.at(-1)?.content), /Completed all tool steps/u);
        assert.equal(
          manager
            .getEntries()
            .filter((entry) => entry.type === "message" && entry.message.role === "toolResult")
            .length,
          toolSteps,
        );
        assert.equal(
          session.extensionRunner.getCommand("mantle-cache-trace") !== undefined,
          treatment,
        );
        if (treatment) {
          const requestCount = requests.length;
          await session.prompt(`/mantle-cache-trace ${reportPath}`);
          assert.equal(requests.length, requestCount, "Export stays local");
          const contents = await readFile(reportPath, "utf8");
          assert.doesNotMatch(
            contents,
            /accepted parcel ID|Evidence for step|fixture_inspect|call_1/u,
          );
          const trace = z
            .object({
              requests: z.array(
                z.object({
                  previous: z.object({ previousInputIsPrefix: z.boolean() }).nullable(),
                  terminal: z
                    .object({
                      cacheReadTokens: z.number().nullable(),
                      cacheWriteTokens: z.number().nullable(),
                    })
                    .nullable(),
                }),
              ),
            })
            .parse(JSON.parse(contents));
          const missing = trace.requests.at(1);
          const zero = trace.requests.at(2);
          assert.ok(missing && zero);
          assert.ok(missing.previous && missing.terminal && zero.terminal);
          assert.equal(missing.previous.previousInputIsPrefix, true);
          assert.equal(missing.terminal.cacheReadTokens, null);
          assert.equal(zero.terminal.cacheReadTokens, 0);
          assert.ok(zero.terminal.cacheWriteTokens !== null && zero.terminal.cacheWriteTokens > 0);
          assert.ok(
            trace.requests.some(
              ({ previous }) => previous !== null && !previous.previousInputIsPrefix,
            ),
            "Compaction changes the prefix",
          );
          await session.prompt(`/mantle-cache-trace ${reportPath}`);
          assert.equal(
            await readFile(reportPath, "utf8"),
            contents,
            "Export never overwrites an existing report",
          );

          const lastRequest = requests.at(-1)?.body;
          assert.ok(lastRequest);
          await session.extensionRunner.emitBeforeProviderRequest(lastRequest);
          const decision = await session.extensionRunner.emitCacheWarmingDecision({
            type: "cache_warming_decision",
            action: "warm",
            warmCost: 0.01,
            missCost: 0.2,
            continuationProbability: 1,
          });
          assert.equal(decision, "warm", "Tracing leaves cache warming decisions to Pi");
          await session.extensionRunner.emitBeforeProviderRequest(lastRequest);
          const stoppedPath = join(cwd, "stopped.json");
          await session.prompt(`/mantle-cache-trace ${stoppedPath}`);
          const stopped = z
            .object({ stoppedForCacheWarming: z.boolean(), requests: z.array(z.unknown()) })
            .parse(JSON.parse(await readFile(stoppedPath, "utf8")));
          assert.equal(stopped.stoppedForCacheWarming, true);
          assert.equal(
            stopped.requests.length,
            trace.requests.length,
            "Discard ambiguous requests and retain prior evidence",
          );
        }

        return { requests, assistants };
      } finally {
        session.dispose();
      }
    } finally {
      if (formerConfig === undefined) {
        delete process.env["STUDIO_CONFIG"];
      } else {
        process.env["STUDIO_CONFIG"] = formerConfig;
      }

      if (formerState === undefined) {
        delete process.env["STUDIO_STATE_DIR"];
      } else {
        process.env["STUDIO_STATE_DIR"] = formerState;
      }
    }
  } finally {
    await server.stop(true);
    await rm(cwd, { recursive: true, force: true });
  }
}

function measure(requests: Awaited<ReturnType<typeof run>>["requests"]) {
  const work = requests.filter((request) => !request.compacting);

  return {
    requests: work.length,
    summaryRequests: requests.length - work.length,
    peakWorkInput: Math.max(...work.map((request) => request.tokens)),
    aboveTier: work.filter((request) => request.tokens > pricingTier).length,
    cumulativeInput: requests.reduce((sum, request) => sum + request.tokens, 0),
    writeCostEstimate: requests.reduce(
      (sum, { tokens }) => sum + (tokens * (tokens > pricingTier ? 5.5 : 2.75)) / 1e6,
      0,
    ),
  };
}

await test("native Pi active tool loop measures context growth and Responses cache fields", async () => {
  const baseline = await run(false);
  const override = await run(true);
  const [first, second, third] = baseline.requests;
  assert.ok(first && second && third);
  assert.equal(typeof first.body.prompt_cache_key, "string");
  assert.equal(second.body.prompt_cache_key, first.body.prompt_cache_key);
  assert.deepEqual(second.body.tools, first.body.tools);
  assert.deepEqual(second.body.input.slice(0, first.body.input.length), first.body.input);
  assert.deepEqual(third.body.input.slice(0, second.body.input.length), second.body.input);
  const [, absentRead, explicitZero] = baseline.assistants;
  assert.ok(absentRead && explicitZero);
  assert.equal(absentRead.usage.cacheRead, 0);
  assert.equal(explicitZero.usage.cacheRead, 0);
  const before = measure(baseline.requests);
  const after = measure(override.requests);
  const summaryIndex = override.requests.findIndex(({ compacting }) => compacting);
  assert.ok(
    summaryIndex > 0 && summaryIndex < override.requests.length - 1,
    "Compaction happens inside the tool loop",
  );
  assert.ok(JSON.stringify(override.requests[summaryIndex]?.body.input).includes(instruction));
  const continuation = JSON.stringify(override.requests[summaryIndex + 1]?.body.input);
  assert.ok(continuation.includes(summary));
  assert.match(continuation, /function_call_output/u);
  for (const { body, compacting } of override.requests) {
    if (compacting) {
      continue;
    }

    const items = z
      .array(z.looseObject({ type: z.string().optional(), call_id: z.string().optional() }))
      .parse(body.input);
    const calls = new Set(
      items.filter(({ type }) => type === "function_call").map(({ call_id }) => call_id),
    );
    for (const result of items.filter(({ type }) => type === "function_call_output")) {
      assert.ok(
        calls.has(result.call_id),
        `Pending tool result ${String(result.call_id)} lost its call during compaction`,
      );
    }
  }
  assert.ok(before.aboveTier >= 3, JSON.stringify(before));
  assert.equal(after.aboveTier, 0, JSON.stringify(after));
  assert.equal(after.summaryRequests, 1, JSON.stringify(after));
  assert.ok(after.cumulativeInput < before.cumulativeInput);
  console.log(
    JSON.stringify({
      baseline: measure(baseline.requests),
      override: measure(override.requests),
      cache: {
        stablePrefix: true,
        absentReadNormalized: absentRead.usage.cacheRead,
        explicitZeroNormalized: explicitZero.usage.cacheRead,
      },
    }),
  );
});
