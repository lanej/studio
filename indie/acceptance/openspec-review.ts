import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { discoverySchema } from "../discovery/model.ts";
import {
  complete,
  completionSchema,
  fixtureHome,
  messageText,
  outputArgument,
  PiTerminal,
  seedSession,
  temporary,
} from "./pi-terminal-fixture.ts";

const change = "native-review";
const errors: unknown[] = [];
let requests = 0;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(http) {
    try {
      assert.equal(new URL(http.url).pathname, "/v1/chat/completions");
      const request = completionSchema.parse(await http.json());
      const prompt = request.messages
        .filter(({ role }) => role === "system")
        .map(messageText)
        .join("\n");
      requests++;
      if (requests === 1) {
        assert.match(prompt, /operator approved this exact native change/u);
        return complete({ role: "assistant", content: "Local approval was observed." });
      }
      assert.equal(requests, 2);
      assert.match(prompt, /reviewed artifacts changed; stop implementation/u);
      assert.doesNotMatch(prompt, /operator approved this exact native change/u);
      return complete({ role: "assistant", content: "Changed artifacts require fresh review." });
    } catch (error) {
      errors.push(error);
      return new Response(String(error), { status: 400 });
    }
  },
});

const home = await temporary("st-native-review-");
try {
  assert(server.port !== undefined);
  const { project, env, state } = await fixtureHome(home, { port: server.port });
  const bin = join(home, "bin");
  await mkdir(bin);
  const guide = join(bin, "socrates");
  const armGuide = join(home, "pause-guide");
  const pausedGuide = join(home, "guide-paused");
  const releaseGuide = join(home, "release-guide");
  await writeFile(
    guide,
    `#!/usr/bin/env bun
import { existsSync, writeFileSync } from "node:fs";
if (existsSync(${JSON.stringify(armGuide)})) {
  writeFileSync(${JSON.stringify(pausedGuide)}, "paused");
  const deadline = Date.now() + 5000;
  while (!existsSync(${JSON.stringify(releaseGuide)}) && Date.now() < deadline) await Bun.sleep(20);
}
console.log("Keep the operator in control of local execution.");
`,
  );
  await chmod(guide, 0o700);
  env["PATH"] = `${bin}:${env["PATH"] ?? ""}`;
  const openspec = join(project, "openspec");
  const changeDir = join(openspec, "changes", change);
  await mkdir(changeDir, { recursive: true });
  await writeFile(join(openspec, "config.yaml"), "schema: spec-driven\n");
  await writeFile(join(changeDir, ".openspec.yaml"), "schema: spec-driven\ncreated: 2026-12-28\nskip_specs: true\n");
  const proposal = join(changeDir, "proposal.md");
  const source =
    "# Proposal\n\n## Why\n\nReduce duplication.\n\n## What Changes\n\nConsolidate a helper.\n\n## Capabilities\n\n### New Capabilities\n\n### Modified Capabilities\n\n## Impact\n\nInternal only.\n";
  await writeFile(
    proposal,
    source.replace("Reduce duplication.", "Reduce duplication. \x1b[38;5;197mArtifact color sample\x1b[0m"),
  );
  const design = join(changeDir, "design.md");
  const designText = "# Design\n\nConsolidate the existing helper.\n";
  await writeFile(design, designText);
  await writeFile(join(changeDir, "tasks.md"), "# Tasks\n\n## 1. Refactor\n- [ ] 1.1 Consolidate the helper.\n");
  const session = (
    await seedSession(
      `
import {SessionManager} from '@earendil-works/pi-coding-agent';
const session=SessionManager.create(process.argv[1]);
session.appendMessage({role:'user',content:'Review the native OpenSpec change.',timestamp:Date.now()});
console.log(session.getSessionFile());
`,
      env,
      [project],
    )
  ).trim();

  const saved = () => {
    using db = new Database(join(state, "discoveries.sqlite"), { readonly: true });
    const row = db.query<{ record: string }, []>("SELECT record FROM discoveries").get();
    assert(row !== null);
    return discoverySchema.parse(JSON.parse(row.record));
  };
  const terminal = new PiTerminal({ project, env, session, rows: 48, output: outputArgument() });
  try {
    await terminal.contains("Review the native OpenSpec change.");
    await terminal.send(`/openspec ${change}\r`);
    await terminal.contains("Consolidate the helper.");
    await terminal.send("/morris-status spec\r");
    await terminal.contains("Artifact color sample");
    assert(!terminal.raw.includes("\x1b[38;5;197m"), "Artifact ANSI must never reach the terminal");
    await terminal.send("\x1b");
    await writeFile(proposal, source);

    const review = async () => {
      await terminal.send("/plan-approve\r");
      await terminal.contains("Authorize local OpenSpec implementation");
      for (let page = 0; page < 4 && terminal.text().includes("Enter next page"); page++) {
        await terminal.send("\r");
        await terminal.pump();
      }
      await terminal.contains("Enter approve local execution");
    };
    await review();
    await terminal.capture("openspec-local-approval");
    await terminal.send("\x1b");
    await terminal.wait(() => !terminal.text().includes("Enter approve local execution"), "Review did not close");
    assert.equal(saved().openSpec?.approval, undefined);
    assert.equal(requests, 0);

    await review();
    await writeFile(proposal, source.replace("Reduce duplication.", "Reduce duplication in the exporter."));
    await terminal.send("\r");
    await terminal.contains("Review them again.");
    assert.equal(saved().openSpec?.approval, undefined);
    assert.equal(requests, 0);

    await review();
    await terminal.send("\r");
    await terminal.contains("Local approval was observed.");
    const approval = saved().openSpec?.approval;
    assert(approval !== undefined);
    assert.equal(requests, 1);

    await writeFile(armGuide, "");
    await terminal.send("Recheck the authority before working.\r");
    await terminal.wait(() => existsSync(pausedGuide), "The guide fixture did not pause");
    await writeFile(proposal, source);
    await writeFile(releaseGuide, "");
    await terminal.contains("Changed artifacts require fresh review.");
    assert.deepEqual(saved().openSpec?.approval, approval);
    assert.equal(saved().handoff, undefined);
    assert.equal(requests, 2);
    assert.deepEqual(errors, []);
  } finally {
    await terminal.close();
  }
} finally {
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}
console.log("Native OpenSpec inspection and local review preserve the operator and artifact approval boundaries.");
