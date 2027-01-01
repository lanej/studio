import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { processFailure, run } from "../process.ts";
import { loopSchema } from "../sessions/store.ts";
import {
  addExtension,
  complete,
  completionSchema,
  fixtureHome,
  messageText,
  outputArgument,
  PiTerminal,
  root,
  seedSession,
  temporary,
  writeJson,
  type Completion,
} from "./pi-terminal-fixture.ts";

const entrySchema = z.object({
  id: z.string().optional(),
  parentSession: z.string().optional(),
  customType: z.string().optional(),
  data: z
    .object({
      id: z.string().nullable().optional(),
      branchPoint: z.string().optional(),
      session: z.string().optional(),
      sequence: z.number().optional(),
    })
    .optional(),
  message: completionSchema.shape.messages.element.optional(),
});
const discoverySchema = z.object({
  id: z.string(),
  conversation: z.string(),
  approved: z.string().optional(),
});
const editorSchema = z.object({ text: z.string(), session: z.string() });
const shutdownSchema = z.object({ pid: z.number() });
const iterationSchema = z.object({
  id: z.string(),
  state: z.string(),
  acknowledgedAt: z.number().optional(),
});

function jsonLines<T>(path: string, schema: z.ZodType<T>): T[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => schema.parse(JSON.parse(line)));
}

function records<T>(path: string, sql: string, schema: z.ZodType<T>): T[] {
  using database = new Database(path, { readonly: true });
  database.run("PRAGMA busy_timeout = 5000");

  return database
    .query<{ record: string }, []>(sql)
    .all()
    .map(({ record }) => schema.parse(JSON.parse(record)));
}

async function processIdentity(pid: number) {
  const raw = await run("ps", ["-p", String(pid), "-o", "pgid=,stat=,lstart="], {
    timeout: 2_000,
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  }).catch((error: unknown) => {
    if (processFailure(error).code === 1) {
      return "";
    }

    throw error;
  });
  if (!(raw.trim() !== "")) {
    return undefined;
  }

  const fields = /^(\d+)\s+(\S+)\s+(.+)$/u.exec(raw.trim());
  assert(fields?.[2] !== undefined && fields[3] !== undefined, raw);
  return { pid, group: Number(fields[1]), state: fields[2], started: fields[3] };
}

async function exercise(output: string | undefined): Promise<void> {
  const home = await temporary("st-loop-");
  const requests: Completion[] = [];
  let held = false;
  let pause: Promise<void> | undefined;
  let release = () => {};
  const hold = () => {
    held = false;
    pause = new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 20,
    async fetch(request) {
      assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
      requests.push(completionSchema.parse(await request.json()));
      const responseNumber = requests.length;
      if (pause !== undefined) {
        held = true;
        await pause;
      }

      return complete({
        role: "assistant",
        content: `Fixture response ${String(responseNumber)} settled.`,
      });
    },
  });
  let terminal: PiTerminal | undefined;
  let primary: { error: unknown } | undefined;
  try {
    assert(server.port !== undefined, "The fixture requires a TCP listener");
    const { project, agent, env, state } = await fixtureHome(home, {
      port: server.port,
      agentName: "agent",
      config: { lead: { tools: { codemode: false } } },
    });
    const fixture = join(home, "fixture.ts");
    const probe = join(home, "editor-probe.json");
    const shutdown = join(home, "shutdown-probe.jsonl");
    await writeFile(
      fixture,
      `import { writeFileSync, appendFileSync } from "node:fs";
export default function(pi) {
  let settled = 0;
  let timer;
  pi.on("session_start", (_event, ctx) => {
    let previous;
    timer = setInterval(() => {
      const snapshot = JSON.stringify({ session: ctx.sessionManager.getSessionId(), text: ctx.ui.getEditorText(), idle: ctx.isIdle() });
      if (snapshot !== previous) { writeFileSync(${JSON.stringify(probe)}, snapshot); previous = snapshot; }
    }, 10);
    timer.unref();
  });
  pi.on("session_shutdown", (event, ctx) => { clearInterval(timer); appendFileSync(${JSON.stringify(shutdown)}, JSON.stringify({pid: process.pid, session: ctx.sessionManager.getSessionId(), reason: event.reason}) + "\\n"); });
  pi.on("agent_settled", (_event, ctx) => { pi.appendEntry("fixture:settled", {session: ctx.sessionManager.getSessionId(), sequence: ++settled}); });
  pi.registerCommand("fixture-dialog", {handler: async (_arg, ctx) => { await ctx.ui.input("Loop admission dialog", "Leave open to verify admission"); }});
}
`,
    );
    await addExtension(agent, fixture);
    const seed = z.object({ session: z.string(), point: z.string(), discovery: z.string() }).parse(
      JSON.parse(
        await seedSession(
          `
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {Discoveries} from './discovery/store.ts';
const project = process.argv[1];
const session=SessionManager.create(project);
const user=text=>session.appendMessage({role:'user',content:text,timestamp:Date.now()});
const assistant=text=>session.appendMessage({role:'assistant',content:[{type:'text',text}],api:'openai-completions',provider:'fixture',model:'tiny',usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()});
user('Original start'); assistant('Original response retained.');
session.appendSessionInfo('Original conversation');
const db=new Discoveries(); const discovery=db.create(project,session.getSessionId(),'Parent approved discovery');db.change(discovery.id,row=>{row.approved='fixture-approved';});db.close();
const point=session.appendCustomEntry('studio:discovery',{id:discovery.id,project:discovery.project,session:session.getSessionId()});
user('Original later continuation'); assistant('Original later answer retained.');
console.log(JSON.stringify({session:session.getSessionFile(),point,discovery:discovery.id}));
`,
          env,
          [project],
        ),
      ),
    );
    const startTerminal = () =>
      new PiTerminal({
        project,
        env: { ...env, OSC7577_TOKEN: "studio-resume-fixture" },
        output,
        session: seed.session,
        args: ["-t", "-codemode", "-na"],
        columns: 120,
        rows: 42,
      });
    let ui = startTerminal();
    terminal = ui;
    const waitForEditor = (text: string, session?: string) =>
      ui.wait(
        () => {
          try {
            const value = editorSchema.parse(JSON.parse(readFileSync(probe, "utf8")));
            return value.text === text && (session === undefined || value.session === session);
          } catch {
            return false;
          }
        },
        `Public editor state did not become ${JSON.stringify(text)} in session ${session ?? "*"}`,
      );
    const command = async (text: string) => {
      if (text.startsWith("/")) {
        await ui.send("\x15");
        await waitForEditor("");
      }

      await ui.send(text);
      await waitForEditor(text);
      await ui.send("\r");
      await waitForEditor("");
    };
    const discoveries = () =>
      records(join(state, "discoveries.sqlite"), "SELECT record FROM discoveries", discoverySchema);
    const loops = join(state, "prompt-loops.sqlite");
    const record = () => {
      const [loop, ...rest] = records(loops, "SELECT record FROM loops", loopSchema);
      assert(loop !== undefined && rest.length === 0, JSON.stringify(rest));
      return loop;
    };
    const start = async () => {
      if (record().needsInspection) {
        await command("/loop status");
        await command("/loop resume inspected");
      } else {
        await command("/loop start");
      }
    };
    const entries = (path: string) => jsonLines(path, entrySchema);
    const waitForSettled = (path: string, sequence: number) =>
      ui.wait(
        () => {
          const transcript = entries(path);

          return transcript.some(
            (entry) =>
              entry.customType === "fixture:settled" &&
              entry.data?.session === transcript[0]?.id &&
              (entry.data?.sequence ?? 0) >= sequence,
          );
        },
        `Run ${String(sequence)} did not durably settle in ${basename(path)}`,
      );
    const children = () =>
      readdirSync(dirname(seed.session))
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => join(dirname(seed.session), name))
        .filter(
          (path) => path !== seed.session && entries(path)[0]?.parentSession === seed.session,
        );

    await ui.contains("Original later answer retained.");
    const resume = () => {
      for (const command of ui.raw.toString("utf8").split("\x1b]7577;").slice(1)) {
        const parts = /:argv=([^:]+):cwd=([^:]+):mac=/u.exec(command.split("\x1b")[0] ?? "");
        if (parts?.[1] !== undefined && parts[2] !== undefined) {
          return { argv: parts[1], cwd: parts[2] };
        }
      }
      return undefined;
    };
    await ui.wait(() => resume() !== undefined, "Pi did not register its resume command");
    const encoded = resume();
    assert(encoded !== undefined);
    const decode = (value: string) => Buffer.from(value, "base64").toString("utf8");
    const argv = encoded.argv.split(",").map(decode);

    function flag(name: string) {
      const index = argv.indexOf(name);
      assert(index >= 0, JSON.stringify(argv));
      return argv[index + 1];
    }

    assert.equal(argv[0], join(root, "scripts/pi"));
    assert.equal(argv[1], "--studio-lead");
    assert(
      argv.includes("--studio-no-default-codemode"),
      "Terminal resume lost the lead codemode default",
    );
    assert.equal(flag("-t"), "-codemode");
    assert.equal(decode(encoded.cwd), project);
    assert.equal(flag("--session"), entries(seed.session)[0]?.id);
    assert.equal(flag("--agent-dir"), agent);
    assert.equal(flag("--extension"), join(root, "extension.ts"));
    assert(argv.includes("--no-mcp"), JSON.stringify(argv));
    assert(
      argv.includes("-na"),
      "The native terminal resume must preserve the project-file opt-out",
    );
    const original = readFileSync(seed.session, "utf8");
    await command("/fork");
    await ui.contains("Original later continuation");
    await ui.send("\r");
    await ui.contains("Fork parent:");
    await ui.wait(() => children().length === 1, "Fork did not create exactly one child session");
    const [child] = children();
    assert(child !== undefined);
    const childId = entries(child)[0]?.id;
    assert(childId !== undefined);
    await waitForEditor("Original later continuation", childId);
    await ui.send("\x15Child independent continuation\r");
    await ui.contains("Fixture response 1 settled.");
    assert.deepEqual(children(), [child]);
    const childEntries = entries(child);
    assert.equal(
      childEntries.findLast((entry) => entry.customType === "studio:session-fork")?.data
        ?.branchPoint,
      seed.point,
    );
    assert.equal(
      childEntries.findLast((entry) => entry.customType === "studio:discovery")?.data?.id,
      null,
    );
    const childText = readFileSync(child, "utf8");
    assert(
      childText.includes("Child independent continuation") &&
        !childText.includes("Original later answer retained."),
      childText,
    );
    assert.equal(readFileSync(seed.session, "utf8"), original);
    await waitForSettled(child, 1);
    await ui.send("Original later continuation");
    await waitForEditor("Original later continuation", childId);
    await command("/plan-draft Child fork discovery");
    try {
      await ui.wait(() => {
        const current = discoveries();

        return (
          current.length === 2 &&
          current.some(
            (item) =>
              item.id !== seed.discovery &&
              item.conversation === childId &&
              item.approved === undefined,
          )
        );
      }, "Child /plan-draft did not create one isolated durable discovery");
      await ui.contains("Fixture response 2 settled.");
      await waitForSettled(child, 2);
    } catch (error) {
      throw new Error(
        `Child discovery diagnostic: ${JSON.stringify({ records: discoveries(), childEntries: entries(child).slice(-12), providerMessages: requests.at(-1)?.messages.slice(-3) })}`,
        { cause: error },
      );
    }
    const planPrompt =
      "Draft or revise the local work breakdown: proposed tasks, dependencies, acceptance criteria, and checks. Child fork discovery";
    const firstRequest = requests[0]?.messages.at(-1);
    const secondRequest = requests[1]?.messages.at(-1);
    assert(firstRequest !== undefined && secondRequest !== undefined);
    assert.equal(messageText(firstRequest), "Child independent continuation");
    assert.equal(messageText(secondRequest), planPrompt);
    assert.deepEqual(
      entries(child).flatMap((entry) =>
        entry.message?.role === "user" ? [messageText(entry.message)] : [],
      ),
      ["Original start", "Child independent continuation", planPrompt],
    );
    await ui.capture("session-fork-child");

    await command("/resume");
    await ui.send("Original conversation");
    await ui.pump(300);
    await ui.send("\x1b[B\r");
    await ui.contains("Original later answer retained.");
    await command("/loop configure 0.25 Repeat fixture progress");
    await ui.contains("Loop paused");
    await start();
    await ui.wait(() => requests.length >= 4, "Loop did not execute twice");
    await ui.wait(() => record().count >= 2, "Loop did not durably settle twice");
    await command("/loop stop");
    await ui.contains("Loop stopped");
    let count = requests.length;
    await ui.pump(800);
    assert.equal(requests.length, count);
    await ui.capture("session-loop-stopped");

    await start();
    await ui.send("Unsent operator draft");
    count = requests.length;
    await ui.pump(800);
    assert.equal(requests.length, count);
    await ui.contains("Unsent operator draft");
    await ui.send("\x15/loop stop\r");
    await start();
    await command("/settings");
    await ui.wait(() => record().state === "paused", "The selector did not pause the loop");
    count = requests.length;
    await ui.pump(800);
    assert.equal(requests.length, count);
    await ui.send("\x1b");
    await command("/loop stop");
    await ui.resize(60, 30);
    await ui.contains("Loop stopped");
    await ui.contains("Repeat fixture progress");
    await ui.capture("session-loop-narrow");
    await ui.resize(120, 42);

    await start();
    await command("/fixture-dialog");
    await ui.contains("Loop admission dialog");
    count = requests.length;
    await ui.pump(800);
    assert.equal(requests.length, count);
    await ui.send("\x1b");
    await command("/loop stop");

    hold();
    await command("Manual busy turn");
    await ui.wait(() => held, "Manual provider turn did not start");
    count = requests.length;
    await start();
    await ui.send("Queued operator input\r");
    await ui.pump(800);
    assert.equal(requests.length, count);
    assert.equal(record().intent, null);
    await command("/loop stop");
    pause = undefined;
    release();
    await ui.wait(() => requests.length > count, "Queued native input was lost");
    await ui.pump(500);
    assert.equal(record().intent, null);

    hold();
    await start();
    await ui.wait(() => held, "Provider did not start held iteration");
    count = requests.length;
    await command("/loop stop");
    assert.equal(record().state, "stopped");
    assert.notEqual(record().intent, null);
    release();
    await ui.wait(() => record().intent === null, "Stopped active iteration did not settle");
    await ui.pump(800);
    assert.equal(requests.length, count);

    hold();
    await start();
    await ui.wait(() => held, "Interrupted provider iteration did not start");
    const pending = record().intent;
    const owner = record().owner;
    assert(pending !== null && owner !== null);
    const before = await processIdentity(owner.pid);
    assert(
      before !== undefined && before.started === owner.started && !before.state.startsWith("Z"),
      JSON.stringify(before),
    );
    assert.equal(before.group, ui.process.pid);
    const shutdownBefore = existsSync(shutdown) ? jsonLines(shutdown, shutdownSchema).length : 0;
    const crash = await ui.pty.crash();
    const after = await processIdentity(owner.pid);
    assert(
      after === undefined || after.started !== owner.started || after.state.startsWith("Z"),
      JSON.stringify(after),
    );
    const shutdowns = existsSync(shutdown)
      ? jsonLines(shutdown, shutdownSchema).slice(shutdownBefore)
      : [];
    assert(!shutdowns.some(({ pid }) => pid === owner.pid), JSON.stringify(shutdowns));
    assert.deepEqual(record().intent, pending);
    terminal = undefined;

    release();
    pause = undefined;
    count = requests.length;
    ui = startTerminal();
    terminal = ui;
    await ui.contains("Loop paused");
    await ui.contains("Uncertain/pending");
    await ui.pump(1000);
    assert.equal(requests.length, count);
    assert.deepEqual(record().intent, pending);
    const settledBeforeManual = record().count;
    await command("Manual recovery inspection");
    await ui.wait(
      () => requests.length === count + 1,
      "Manual recovery inspection did not reach provider",
    );
    await ui.contains(`Fixture response ${String(count + 1)} settled.`);
    assert.deepEqual(record().intent, pending);
    assert.equal(record().count, settledBeforeManual);
    count = requests.length;
    await command("/loop status");
    await ui.contains("inspection does not prove provider completion");
    await ui.capture("session-loop-recovery");
    await command("/loop resume inspected");
    await ui.wait(
      () => requests.length > count,
      "Explicit inspected resume did not dispatch a new iteration",
    );
    await command("/loop stop");
    assert.notEqual(record().intent?.id, pending.id);
    assert.equal(
      discoveries().find(({ id }) => id === seed.discovery)?.approved,
      "fixture-approved",
    );
    const journal = records(loops, "SELECT record FROM iterations", iterationSchema);
    const uncertain = journal.filter(({ id }) => id === pending.id);
    assert(
      uncertain.length === 1 &&
        uncertain[0]?.state === "uncertain" &&
        uncertain[0].acknowledgedAt !== undefined,
      JSON.stringify(uncertain),
    );
    await ui.send("\x15");
    await ui.send("/quit");
    await ui.send("\r");
    await ui.wait(() => {
      const command = ui.raw.toString("utf8").split("To resume this session:").at(1);

      return (
        command?.includes("--studio-no-default-codemode") === true &&
        command.includes("--tools -codemode") &&
        command.includes("--no-approve")
      );
    }, "Printed lead resume command omitted the tool or project-file opt-out");
    console.log(
      JSON.stringify({
        providerRequests: requests.length,
        settledLoopIterations: record().count,
        iterationJournalEntries: journal.length,
        forkPointVerified: true,
        parentUnchangedAtFork: true,
        childDiscoveryIsolated: true,
        nativeSelectorPaused: true,
        draftPreserved: true,
        queuedInputRetained: true,
        stoppedActiveTurnSettled: true,
        uncertainIntentPreservedAndAcknowledged: true,
        automaticReplayRequests: 0,
        crash: {
          ...crash,
          host: { before, after, originalIdentityStopped: true, orderlyShutdownObserved: false },
        },
      }),
    );
  } catch (error) {
    primary = { error };
  } finally {
    release();
    try {
      await terminal?.close();
      await server.stop(true);
      await rm(home, { recursive: true, force: true });
    } catch (error) {
      let providerStopFailure: string | undefined;
      try {
        await server.stop(true);
      } catch (stopError) {
        providerStopFailure = String(stopError);
      }
      const receipt = {
        pid: terminal?.process.pid,
        ...terminal?.pty.cleanupReceipt,
        returnCode: terminal?.process.exitCode,
        signalCode: terminal?.process.signalCode,
        failure: String(error),
        providerStopFailure,
        workspaceRetained: home,
      };
      await writeJson(join(home, "session-loop-cleanup.json"), receipt).catch(
        (failure: unknown) => {
          console.error("Could not persist cleanup receipt", failure);
        },
      );
      console.error("Retained uncertain fixture workspace", receipt);
      primary ??= { error };
    }
  }
  if (primary !== undefined) {
    throw primary.error instanceof Error
      ? primary.error
      : new Error("Native session-loop acceptance failed", { cause: primary.error });
  }
}

await exercise(outputArgument());
console.log(
  "Native session fork/return, visible repeated loop, draft/dialog guards, stop during turn, and uncertain restore passed.",
);
