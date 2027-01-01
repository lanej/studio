import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { sageCaptureTheme } from "./capture-theme.ts";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { BeadsError } from "@lanej/task-runtime/beads";
import { z } from "zod";
import sage from "../resources/sage-midnight.json" with { type: "json" };
import {
  defaultPaneKeybindings,
  paneKeyHint,
  paneKeyPair,
} from "../components/pane-keybindings.ts";
import { fixtureProducerApi } from "./producer-source.ts";
import { ExecutionBeads } from "../execution/beads.ts";
import { ExecutionStore, executionSchema, ExecutionPhase } from "../execution/store.ts";
import { requireProducer } from "../integrations/producer.ts";
import { processStart } from "../process.ts";
import { Discoveries } from "../discovery/store.ts";
import { HandoffPhase } from "../discovery/model.ts";
import { TerminalScreen } from "./terminal-screen.ts";
import type { NativeBeads } from "./beads-fixture.ts";
import type { BeadsHttpSource } from "./beads-http-fixture.ts";

export async function checkRuntimeStatus(
  fixture: NativeBeads,
  source: BeadsHttpSource,
): Promise<void> {
  const state = join(fixture.directory, "status-state");
  const config = join(fixture.directory, "status-config.json");
  const project = {
    root: fixture.workspace,
    source,
    base: "main",
    beadsWorkspace: fixture.workspace,
    beadsDatabase: "fixture",
  };
  await writeFile(config, JSON.stringify({ runtime: { projects: [project] } }));
  const title = "Publish the operator handbook";
  const description = "Publish the `reviewed handbook` in the agreed window.";
  const criteria = "The **index** links to the new handbook.";
  const graph = randomUUID();
  const leadSession = randomUUID();
  const created = await fixture.command([
    "create",
    "--title",
    title,
    "--type",
    "task",
    "--priority",
    "2",
    "--description",
    description,
    "--acceptance",
    criteria,
    "--metadata",
    JSON.stringify({ "studio.graph": graph }),
    "--json",
  ]);
  assert.equal(created.code, 0, created.stderr);
  const { id } = z.object({ id: z.string() }).parse(JSON.parse(created.stdout));
  const service = new ExecutionBeads(source);
  const retained = await service.get(id);
  const attempt = randomUUID();
  const recording = { id: attempt, token: randomUUID() };
  const previous = { id: attempt, token: randomUUID() };
  const store = new ExecutionStore(state);
  const discoveries = new Discoveries(state);
  const enrolled = {
    ...project,
    id: source.projectId,
    merge: false,
    beadsExecutable: "bd",
    verificationReadPaths: [],
  };
  try {
    store.enroll(enrolled);
    store.setSupervisor({
      id: randomUUID(),
      pid: process.pid,
      started: await processStart(process.pid),
      stop: false,
    });
    const now = Date.now();
    const earlierHours = [
      4, 0, 0, 11, 0, 0, 0, 0, 4, 0, 9, 23, 15, 0, 0, 7, 14, 0, 0, 15, 18, 12, 3,
    ];
    for (const [index, thousands] of earlierHours.entries()) {
      const minutesAgo = (earlierHours.length - index) * 60 + 30;
      store.recordUsage(now - minutesAgo * 60_000, thousands * 1000, 0);
    }
    for (const [startMinutesAgo, scale] of [
      [51, 100],
      [34, 150],
      [21, 250],
    ] as const) {
      for (const [offset, weight] of [1, 2, 4, 7, 5, 3, 2].entries()) {
        store.recordUsage(now - (startMinutesAgo - offset) * 60_000, weight * scale, 0);
      }
    }
    store.recordUsage(now - 2 * 60_000, 500, 125);
    const discovery = discoveries.create(project.root, leadSession, "Operator handbook");
    discoveries.change(discovery.id, (row) => {
      row.revision = graph;
      row.approved = "approved";
      row.graph = { handbook: id };
      row.handoff = {
        operation: randomUUID(),
        digest: "approved",
        revision: graph,
        target: enrolled,
        phase: HandoffPhase.Complete,
      };
    });
    store.saveAttempt(
      executionSchema.parse({
        id: attempt,
        project: source.projectId,
        phase: ExecutionPhase.Complete,
        launchToken: recording.token,
        launchSettled: true,
        bead: retained,
        message: "Previous Studio run settled",
        summary: "Handbook draft validated",
        verification: {
          summary: "Handbook links checked",
          check: ["bun", "test"],
          gitHead: "fixture-head",
          gitState: "clean",
          exitCode: 0,
          output: "",
        },
        publication: "fixture-publication",
        mergeReceipt: JSON.stringify({ state: "requested" }),
        sessions: ["/retained/worker.jsonl"],
      }),
    );
    store.observation.start(previous);
    store.observation.append(previous, {
      role: "worker",
      kind: "text",
      text: "First launch retained before retry",
    });
    store.observation.finish(previous);
    store.observation.start(recording);
    store.observation.append(recording, {
      role: "worker",
      kind: "text",
      text: "Checked the `handbook links`",
    });
    store.observation.append(recording, {
      role: "review",
      kind: "result",
      text: "Independent review accepted the handbook",
    });
    for (const [id, text, verbatimRead] of [
      ["reference", "# Release notes\n\nSee the `rollout guide`.", true],
      ["legacy", "# Historical read", false],
    ] as const) {
      const path = `reference/${id}.md`;
      store.observation.append(recording, {
        role: "worker",
        kind: "call",
        text: `read ${path}`,
        presentation: { kind: "call", id, name: "read", args: { path } },
      });
      store.observation.append(recording, {
        role: "worker",
        kind: "result",
        text,
        presentation: {
          kind: "result",
          id,
          content: text,
          isError: false,
          ...(verbatimRead ? { verbatimRead } : {}),
        },
      });
    }
    store.observation.finish(recording);
  } finally {
    discoveries.close();
    store.close();
  }
  const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const producerLauncher = await requireProducer();
  const agent = join(fixture.directory, "status-agent");
  await mkdir(join(agent, "themes"), { recursive: true });
  await writeFile(join(agent, "settings.json"), JSON.stringify({ theme: "sage-midnight" }));
  await writeFile(
    join(agent, "themes", "sage-midnight.json"),
    JSON.stringify({ ...sage, colors: { ...sage.colors, mdCode: sage.colors.error } }),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: agent,
    STUDIO_CONFIG: config,
    STUDIO_STATE_DIR: state,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    ZELLIJ_SESSION_NAME: undefined,
  };
  await using api = await fixtureProducerApi(producerLauncher, env);
  env["STUDIO_PRODUCER_SOCKET"] = api.socket;
  const operator = (action: string, target: string, ...flags: string[]) =>
    Bun.spawnSync([producerLauncher, "bead", action, source.projectId, target, ...flags], {
      env,
      stderr: "pipe",
    });
  const wrong = operator("delete", id, "--confirm", "other-id");
  assert.equal(wrong.exitCode, 1);
  assert.match(wrong.stderr.toString(), /exact bead ID/u);
  const database = new Database(join(state, "runtime.sqlite"));
  try {
    database.run(
      "UPDATE records SET record=json_set(record, '$.claimLabel', ?) WHERE kind='project' AND id=?",
      ["legacy-scope", source.projectId],
    );
    const retainedStatus = Bun.spawnSync([process.execPath, cli, "runtime", "status", "--json"], {
      env,
    });
    assert.equal(retainedStatus.exitCode, 0, retainedStatus.stderr.toString());
    const refused = operator("delete", id, "--confirm", id);
    assert.equal(refused.exitCode, 1);
    assert.match(refused.stderr.toString(), /retained claim label/u);
    assert.equal((await service.get(id)).revision, retained.revision);
    database.run(
      "UPDATE records SET record=json_remove(record, '$.claimLabel') WHERE kind='project' AND id=?",
      [source.projectId],
    );
  } finally {
    database.close();
  }

  const producer = "\u{F0FCE} Producer";
  const closeHint = paneKeyHint(defaultPaneKeybindings.runtimeStatus.close, "close");
  let output = "";
  let transcript = "";
  let screenError: Error | undefined;
  const artifacts = process.env["STUDIO_ACCEPTANCE_OUTPUT"];
  const decoder = new TextDecoder();
  const screen = new TerminalScreen(160, 26, sageCaptureTheme);
  const child = Bun.spawn([process.execPath, cli, "runtime", "status"], {
    env,
    terminal: {
      cols: screen.columns,
      rows: screen.rows,
      data(_terminal, data) {
        screen.feed(data).catch((cause: unknown) => {
          screenError ??= new Error("Could not reconstruct native terminal output", { cause });
        });
        const text = decoder.decode(data, { stream: true });
        output += text;
        if (artifacts !== undefined) {
          transcript += text;
        }
      },
    },
  });
  const terminal = child.terminal;
  assert(terminal !== undefined);
  const see = async (expected: string) => {
    const deadline = Date.now() + 10_000;
    while (
      !stripTerminalSequences(output).includes(expected) &&
      Date.now() < deadline &&
      child.exitCode === null
    ) {
      await Bun.sleep(20);
    }
    if (screenError !== undefined) {
      throw screenError;
    }

    assert(
      stripTerminalSequences(output).includes(expected),
      `Missing ${expected} in PTY output:\n${output.slice(-4000)}`,
    );
  };
  const resize = (columns: number, rows: number) => {
    output = "";
    screen.resize(columns, rows);
    terminal.resize(columns, rows);
  };
  const send = (value: string) => {
    output = "";
    terminal.write(value);
  };
  const capture = async (name: string) => {
    if (artifacts === undefined) {
      return;
    }

    await mkdir(artifacts, { recursive: true });
    await writeFile(join(artifacts, `${name}.ansi`), transcript);
  };
  const captureDashboard = async (name: string, extent: "content" | "viewport" = "content") => {
    if (artifacts === undefined) {
      return;
    }

    await mkdir(artifacts, { recursive: true });
    const lastRow =
      extent === "viewport"
        ? screen.rows
        : screen.display.slice(0, -1).findLastIndex((line) => line.trim() !== "") + 2;
    await screen.writePng(join(artifacts, `${name}.png`), { lastRow });
  };
  try {
    await see(producer);
    assert(
      output.includes("\x1b[38;2;149;181;211m\u{F0FCE}"),
      "Producer uses its blue terminal glyph",
    );
    await see("12.5K tokens (1h)");
    await see("Tokens/hour");
    await see("Completed");
    await screen.settled();
    const header = screen.display[0] ?? "";
    for (const label of [
      producer,
      "Supervisor live",
      `PID ${String(process.pid)}`,
      "Active workers 0",
      "Reviewers 0",
      "100 tok/min (5m)",
      "12.5K tokens (1h)",
    ]) {
      assert(header.includes(label), `Missing ${label} in the header: ${header}`);
    }
    assert(
      screen.display.some((line) => /Tokens\/min.*peak 1\.8K.*Tokens\/hour.*peak 23K/u.test(line)),
    );
    assert(screen.display.some((line) => /−60m.*now.*−24h.*now/u.test(line)));
    assert(screen.display.some((line) => /[▁-█]/u.test(line)));
    await captureDashboard("runtime-usage-wide");
    resize(48, 26);
    await see("12.5K/1h");
    await see("Tokens/hour");
    await screen.settled();
    const compact = screen.display.join("\n");
    for (const label of [
      "Workers 0",
      "Rev 0",
      "Tokens/min",
      "Tokens/hour",
      "60m",
      "24h",
      closeHint,
    ]) {
      assert(compact.includes(label), `Missing ${label} in the narrow dashboard:\n${compact}`);
    }
    assert(
      !screen.display.some((line) => line.includes("Tokens/min") && line.includes("Tokens/hour")),
    );
    await captureDashboard("runtime-usage-narrow");
    resize(32, 26);
    await see(producer);
    assert(
      output.includes("\x1b[38;2;149;181;211m\u{F0FCE}"),
      "Compact Producer title keeps its blue glyph",
    );
    await see("12.5K/1h");
    await screen.settled();
    for (const fact of ["Workers 0", "Rev 0", "100 tok/min", "12.5K/1h"]) {
      assert(
        screen.display.some((line) => line.includes(fact)),
        `Missing ${fact} at 32 columns`,
      );
    }
    resize(100, 8);
    await see(closeHint);
    await screen.settled();
    assert.doesNotMatch(screen.display.join("\n"), /Tokens\/min|Tokens\/hour/u);
    assert(screen.display.some((line) => line.includes("Attempts")));
    resize(22, 8);
    await see("Completed");
    await screen.settled();
    assert(
      screen.display.at(-1)?.includes(closeHint) === true,
      "The minimum viewport keeps the footer and attempt list",
    );
    resize(100, 26);
    await see("Completed");
    send("\r");
    await see(id);
    await capture("runtime-dashboard");
    await captureDashboard("runtime-dashboard-100", "viewport");
    send("jv");
    await see("Retained transcript");
    await see("Checked the handbook links");
    assert(
      output.includes("\x1b[38;2;241;140;150mhandbook links"),
      "Worker transcript honors the configured theme",
    );
    await see("Independent review accepted the handbook");
    send("\x0f");
    await see("See the rollout guide.");
    await see("# Historical read");
    assert.doesNotMatch(stripTerminalSequences(output), /# Release notes|`rollout guide`/u);
    assert(
      output.includes("\x1b[38;2;241;140;150mrollout guide"),
      "Worker file reads honor the configured theme",
    );
    await capture("runtime-retained-transcript");
    send("h");
    await see("Previous launch");
    await see("First launch retained before retry");
    send("l");
    await see("Checked the handbook links");
    send("\x1b");
    await see("Attempts");
    send("\r");
    await see("Status matrix");
    await see(`${id} · ${title}`);
    await see("Live record");
    await see("Retained attempt");
    await see("Acceptance criteria");
    await see("Publish the reviewed handbook in the agreed window.");
    await see("The index links to the new handbook.");
    assert(
      output.includes("\x1b[38;2;183;203;145mreviewed handbook"),
      "Task preview uses the bundled Sage theme",
    );
    assert.doesNotMatch(stripTerminalSequences(output), /`reviewed handbook`|\*\*index\*\*/u);
    await see("[e] Edit");
    await see("[c] Close");
    await see("[d] Delete");
    assert(output.includes("\x1b[48;2;13;21;19m"), "Sage Midnight surface");
    assert(output.includes("\x1b[38;2;140;197;204mLive record"), "Live record uses Sage info");
    const pillFill = "\x1b[48;2;38;53;45m";
    assert(output.includes(`${pillFill}\x1b[38;2;196;178;217m P2 `), "P2 has a compact Sage pill");
    assert(
      output.includes(`${pillFill}\x1b[38;2;221;167;131m Unassigned `),
      "Unassigned uses Sage attention",
    );
    assert(output.includes("\x1b[38;2;144;159;149mNone pending"), "Idle decisions use Sage off");
    assert(
      output.includes(`${pillFill}\x1b[38;2;166;205;130m Available `),
      "Available actions use Sage success",
    );
    await capture("runtime-task");
    const liveChange = await fixture.command(["update", id, "--title", `${title} refresh probe`]);
    assert.equal(liveChange.code, 0, liveChange.stderr);
    await see(`${title} refresh probe`);
    const restored = await fixture.command(["update", id, "--title", title]);
    assert.equal(restored.code, 0, restored.stderr);
    output = "";
    send("r");
    await see(`${id} · ${title}`);
    resize(58, 26);
    await see("State / evidence");
    await see("Retained attempt");
    await see("Esc back");
    await see("The index links to the new handbook.");
    assert.doesNotMatch(stripTerminalSequences(output), /Unassigned\s*·/u);
    await capture("runtime-task-narrow");
    resize(100, 26);
    await see("Acceptance criteria");
    send("e");
    await see("Edit bead");
    await see("Ctrl+S save");
    await capture("runtime-edit");
    send(" draft");
    send("\x1b");
    await see("Status matrix");
    assert.equal((await service.get(id)).title, title);
    send("e");
    await see("Edit bead");
    send("\x15\x13");
    await see("Enter a nonempty title on one line");
    send(
      `${title} revised\t\rRetain the publication receipt.\t\rRecord the link check.\t\x15P1\x13`,
    );
    await see("updated in Beads");
    const edited = await service.get(id);
    assert.equal(edited.title, `${title} revised`);
    assert.equal(edited.description, `${description}\nRetain the publication receipt.`);
    assert.equal(edited.acceptance_criteria, `${criteria}\nRecord the link check.`);
    assert.equal(edited["priority"], 1);
    send("e");
    await see("Edit bead");
    send(" unsaved");
    await see("unsaved");
    const concurrent = await fixture.command(["update", id, "--priority", "0"]);
    assert.equal(concurrent.code, 0, concurrent.stderr);
    send("\x13");
    await see("authority changed");
    assert.equal((await service.get(id)).title, edited.title);
    send(" more");
    await see("unsaved more");
    send("\x1b");
    await see("Status matrix");
    send("r");
    await see("Bead refreshed");
    assert(
      output.includes("\x1b[7m\x1b[38;2;241;140;150m P0 "),
      "P0 uses the Sage error color as its fill",
    );
    send("\t");
    await see("Execution matrix");
    await see("No PID recorded");
    await see("Execution identity");
    await see(attempt);
    await capture("runtime-execution");
    send("\t");
    await see("Evidence matrix");
    await see("Passed");
    await see("Exit 0");
    await see("Record retained");
    await see("/retained/worker.jsonl");
    await capture("runtime-evidence-matrix");
    send("c");
    await see("Close bead");
    const changed = await fixture.command([
      "update",
      id,
      "--description",
      "Changed after the preview loaded\n\n- Review the `receipt`.",
    ]);
    assert.equal(changed.code, 0, changed.stderr);
    send("Superseded by the published handbook\r");
    await see("authority changed");
    assert.equal((await service.get(id)).status, "open");
    send("\tr");
    await see("Changed after the preview loaded");
    await see("Review the receipt.");
    assert.doesNotMatch(stripTerminalSequences(output), /`receipt`/u);
    send("c");
    await see("Close bead");
    send("Superseded by the published handbook\r");
    await see("closed in Beads");
    assert.equal((await service.get(id))["close_reason"], "Superseded by the published handbook");
    const dependent = await fixture.command([
      "create",
      "--title",
      "Publish the handbook index",
      "--type",
      "task",
      "--json",
    ]);
    assert.equal(dependent.code, 0, dependent.stderr);
    const dependentId = z.object({ id: z.string() }).parse(JSON.parse(dependent.stdout)).id;
    const linked = await fixture.command(["dep", "add", dependentId, id]);
    assert.equal(linked.code, 0, linked.stderr);
    send("r");
    await see("Bead refreshed");
    send("d");
    await see("Delete bead");
    await capture("runtime-delete");
    send("wrong-id\r");
    await see("Enter the exact bead ID");
    assert.equal((await service.get(id)).status, "closed");
    send("\x1b");
    const { nextTab, previousTab } = defaultPaneKeybindings.runtimeTask;
    await see(`${paneKeyPair(nextTab, previousTab)} sections`);
    send("d");
    await see("Delete bead");
    send(`${id}\r`);
    await see("Beads HTTP 400");
    assert.equal((await service.get(id)).status, "closed");
    const unlinked = await fixture.command(["dep", "remove", dependentId, id]);
    assert.equal(unlinked.code, 0, unlinked.stderr);
    send("r");
    await see("Bead refreshed");
    send("d");
    await see("Delete bead");
    send(`${id}\r`);
    await see("deleted in Beads");
    await see("Retained brief");
    await see("Publish the reviewed handbook in the agreed window.");
    assert.doesNotMatch(stripTerminalSequences(output), /`reviewed handbook`/u);
    await assert.rejects(
      service.get(id),
      (cause) => cause instanceof BeadsError && cause.status === 404,
    );
    send("l");
    await see("Owning lead");
    await see(leadSession);
    await see(`/tasks ${id}`);
    send("\x1b");
    await see(producer);
    send("q");
    assert.equal(await Promise.race([child.exited, Bun.sleep(5000).then(() => undefined)]), 0);
    const close = operator("close", dependentId, "--reason", "Index published");
    assert.equal(close.exitCode, 0, close.stderr.toString());
    assert.equal((await service.get(dependentId))["close_reason"], "Index published");
    const deleted = operator("delete", dependentId, "--confirm", dependentId);
    assert.equal(deleted.exitCode, 0, deleted.stderr.toString());
    await assert.rejects(
      service.get(dependentId),
      (cause) => cause instanceof BeadsError && cause.status === 404,
    );
    const history = new ExecutionStore(state, true);
    try {
      assert.equal(history.attempt(attempt).bead?.id, id);
    } finally {
      history.close();
    }
    const parkedTask = await fixture.command([
      "create",
      "--title",
      "Superseded task",
      "--type",
      "task",
      "--json",
    ]);
    assert.equal(parkedTask.code, 0, parkedTask.stderr);
    const parkedId = z.object({ id: z.string() }).parse(JSON.parse(parkedTask.stdout)).id;
    const parkedAttempt = randomUUID();
    await service.claim(await service.get(parkedId), parkedAttempt);
    const claim = await service.get(parkedId);
    const retainedState = new ExecutionStore(state);
    try {
      retainedState.saveAttempt(
        executionSchema.parse({
          id: parkedAttempt,
          project: source.projectId,
          bead: claim,
          revision: claim.revision,
          phase: ExecutionPhase.Parked,
          launchSettled: true,
          message: "Awaiting operator review",
        }),
      );
      const started = await processStart(process.pid);
      retainedState.change(parkedAttempt, (row) => {
        row.pid = process.pid;
        row.started = started;
      });
      const liveRefusal = operator("delete", parkedId, "--confirm", parkedId);
      assert.equal(liveRefusal.exitCode, 1);
      assert.match(liveRefusal.stderr.toString(), /active assignment/u);
      assert.equal((await service.get(parkedId)).assignee, claim.assignee);
      retainedState.change(parkedAttempt, (row) => {
        row.pid = undefined;
        row.started = undefined;
      });
      const dependentTask = await fixture.command([
        "create",
        "--title",
        "Held dependent",
        "--type",
        "task",
        "--json",
      ]);
      assert.equal(dependentTask.code, 0, dependentTask.stderr);
      const dependentTaskId = z
        .object({ id: z.string() })
        .parse(JSON.parse(dependentTask.stdout)).id;
      assert.equal((await fixture.command(["dep", "add", dependentTaskId, parkedId])).code, 0);
      const refused = operator("delete", parkedId, "--confirm", parkedId);
      assert.equal(refused.exitCode, 1);
      assert.match(refused.stderr.toString(), /Beads HTTP 400/u);
      assert.equal(retainedState.attempt(parkedAttempt).beadDeletionPending, undefined);
      assert.equal((await service.get(parkedId)).assignee, claim.assignee);
      assert.equal((await fixture.command(["dep", "remove", dependentTaskId, parkedId])).code, 0);
      const deletedClaim = operator("delete", parkedId, "--confirm", parkedId);
      assert.equal(deletedClaim.exitCode, 0, deletedClaim.stderr.toString());
      await assert.rejects(
        service.get(parkedId),
        (cause) => cause instanceof BeadsError && cause.status === 404,
      );
      assert.equal(retainedState.attempt(parkedAttempt).phase, ExecutionPhase.Retired);
      assert.equal(retainedState.attempt(parkedAttempt).revision, claim.revision);
      // Recreate the local state left by a lost response after Beads committed the delete.
      retainedState.change(parkedAttempt, (row) => {
        row.phase = ExecutionPhase.Parked;
        row.beadDeletionPending = true;
      });
      const reconciled = operator("delete", parkedId, "--confirm", parkedId);
      assert.equal(reconciled.exitCode, 0, reconciled.stderr.toString());
      assert.equal(retainedState.attempt(parkedAttempt).phase, ExecutionPhase.Retired);
    } finally {
      retainedState.close();
    }
  } finally {
    if (child.exitCode === null) {
      child.kill();
    }

    terminal.close();
    await child.exited;
    screen.dispose();
  }
}
