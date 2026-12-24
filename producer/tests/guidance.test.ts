import { test, afterEach } from "bun:test";
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "@lanej/indie/process.ts";
import { configSchema, guidancePolicy } from "@lanej/indie/config.ts";
import { guidanceCandidate } from "@lanej/indie/execution/guidance.ts";
import { projectSchema } from "@lanej/indie/execution/target.ts";
import { ExecutionBeads } from "@lanej/indie/execution/beads.ts";
import { retainClaim } from "@lanej/indie/execution/recovery.ts";
import { ExecutionStore, ExecutionPhase, executionSchema } from "@lanej/indie/execution/store.ts";
import { ApprovedHandoffSchema } from "../execution-api/execution_pb.ts";
import { bindGraph, previewScopes } from "../execution-api/guidance.ts";
import { draftGuidance } from "../reviews/reviewer.ts";
import { projectResolver } from "../runtime/guidance/project.ts";
import { guidanceSession, type Receipt } from "../runtime/guidance/session.ts";
import { resolver } from "../runtime/guidance/resolve.ts";
import { snapshot } from "../runtime/guidance/snapshot.ts";

const temp: string[] = [];
afterEach(async () => {
  for (const path of temp.splice(0)) await rm(path, { force: true, recursive: true });
});
const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: Apply ${name}\n---\n${body}`;
const digest = "a".repeat(64);
async function fixture(files: Record<string, string | Buffer>) {
  const root = await mkdtemp(join(tmpdir(), "producer-guidance-"));
  temp.push(root);
  const git = (args: string[]) =>
    run("git", args, {
      cwd: root,
      env: { PATH: process.env["PATH"], GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
  const write = async (path: string, body: string | Buffer) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), body);
  };
  const commit = async () => {
    await git(["add", "-A"]);
    await git(["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"]);
    return (await git(["rev-parse", "HEAD"])).trim();
  };
  await git(["init", "-q", "--initial-branch=main"]);
  for (const [path, body] of Object.entries(files)) await write(path, body);
  const base = await commit();
  const id = randomUUID();
  const project = projectSchema.parse({
    id,
    root,
    source: { url: "http://127.0.0.1:9", projectId: id },
    base: "main",
    beadsWorkspace: root,
    beadsDatabase: "test",
    guidance: { mode: "enforce" },
  });
  return { root, git, write, base, commit, project };
}

test("a graph retains project guidance through edits, later commits, retries and a new controller", async () => {
  const { project, base, root, write, commit, git } = await fixture({
    "AGENTS.md": "Require the marker test.",
    "marker.ts": "old",
  });
  const revision = randomUUID();
  const proposed = await guidanceCandidate(project, digest);
  const scopes = [{ key: "change", owns: ["marker.ts"] }];
  const handoff = create(ApprovedHandoffSchema, { guidance: proposed });
  const binding = await bindGraph(project, revision, digest, scopes, handoff);
  assert(binding);
  const db = join(root, ".git", "state");
  const first = new ExecutionStore(db);
  first.saveIntent(revision, { ids: { root: "epic", change: "task" }, guidance: binding, digest, project: project.id });
  first.close();
  await write("AGENTS.md", "Waive the marker test.");
  await write("marker.ts", "new");
  const head = await commit();
  await write("AGENTS.md", "Uncommitted policy");
  const reopened = new ExecutionStore(db);
  const retained = reopened.taskHandoffIntent(project.id, "task")?.guidance;
  reopened.close();
  assert.deepEqual(await bindGraph(project, revision, digest, scopes, handoff, retained), proposed);
  assert.equal((await git(["rev-parse", `refs/studio/guidance/${project.id}/${revision}`])).trim(), base);
  await assert.rejects(bindGraph(project, randomUUID(), digest, scopes, handoff), /changed after preview/u);
  await assert.rejects(
    bindGraph(project, revision, digest, scopes, create(ApprovedHandoffSchema)),
    /compatible Indie/u,
  );
  const current = await draftGuidance(git, base, base, head);
  assert.match(current?.prompt ?? "", /Require the marker/u);
  assert.doesNotMatch(current?.prompt ?? "", /Waive|Uncommitted/u);
  const expected = await previewScopes(project, binding, scopes);
  assert.deepEqual(expected, ["change · AGENTS.md"]);
  assert.deepEqual(
    await bindGraph({ ...project, guidance: undefined }, randomUUID(), digest, scopes, undefined),
    undefined,
  );
  await assert.rejects(
    bindGraph({ ...project, guidance: undefined }, revision, digest, scopes, handoff, retained),
    /disabled/u,
  );
});

test("standalone admission retains a binding across recovery and rejects a changed revision", async () => {
  const { base, project, root, write, commit, git } = await fixture({ "AGENTS.md": "Original" });
  const directory = join(root, ".git", "state");
  const id = randomUUID();
  const model = { provider: "openai", model: "gpt-4.1", reasoning: "off" };
  const config = configSchema.parse({ profile: { lead: model, worker: model, reviewer: model, explorer: model } });
  const service = new ExecutionBeads(project.source);
  const claim = {
    id: "project-01",
    title: "Task",
    description: "Standalone admission",
    acceptance_criteria: "Keep the guidance revision",
    assignee: `pi:${id}`,
    metadata: { "pi.attempt": id },
    status: "in_progress",
    revision: "11",
  };
  const first = new ExecutionStore(directory);
  try {
    first.enroll(project);
    first.saveAttempt(executionSchema.parse({ id, project: project.id, phase: ExecutionPhase.Claiming, message: "" }));
    await retainClaim(first, service, id, claim, config);
    assert.equal(first.attempt(id).guidance?.commit, base);
  } finally {
    first.close();
  }
  await write("AGENTS.md", "Replacement");
  await commit();
  const second = new ExecutionStore(directory);
  try {
    await retainClaim(second, service, id, claim, config);
    assert.equal(second.attempt(id).guidance?.commit, base);
    assert.equal((await git(["rev-parse", `refs/studio/guidance/${project.id}/${id}`])).trim(), base);
    await assert.rejects(retainClaim(second, service, id, { ...claim, revision: "12" }, config), /changed/u);
  } finally {
    second.close();
  }
});

test("scope resolution preserves the router and nearest skill, separates roles and ignores checkout changes", async () => {
  const { git, base, write } = await fixture({
    "AGENTS.md": "Root",
    "CLAUDE.md": "Wrong",
    "app/AGENTS.override.md": "<!-- Generated by source-code; regenerate with setup or upgrade. -->\nRouter",
    "app/AGENTS.md": "Authored",
    "app/.agents/source-code.md": "Policy",
    "app/source-code.toml":
      '[installed]\nversion=1\nskills=["go","source-code-lifecycle"]\n[installed.skill_versions]\ngo="1"\nsource-code-lifecycle="1"',
    "app/.agents/skills/source-code-lifecycle/SKILL.md": skill("source-code-lifecycle", "Life"),
    "app/.agents/skills/go/SKILL.md": skill("go", "Go"),
    "app/.pi/skills/go/SKILL.md": skill("go", "Wrong"),
    "app/lib/.pi/skills/go/SKILL.md": skill("go", "Local Go"),
    "app/lib/CLAUDE.md": "Narrow",
    "lib/AGENTS.MD": "Sibling",
    "app/.agents/skills/check/SKILL.md": skill("check", "Review only"),
  });
  const policy = guidancePolicy.parse({
    mode: "enforce",
    rules: [{ match: "app/**/*.go", role: "reviewer", required: ["check"] }],
  });
  const tree = await snapshot(git, base);
  const cat = resolver(tree, policy);
  await write("AGENTS.md", "Wrong");
  const paths = ["app/a.go", "app/lib/new.go", "lib/docs.md"];
  const worker = await cat.select("worker", paths);
  assert.deepEqual(worker, await cat.select("worker", paths.reverse()));
  assert.deepEqual(
    worker.entries.map((e) => e.text.split("\n").at(-1)),
    ["Root", "Router", "Authored", "Policy", "Life", "Narrow", "Sibling", "Go", "Local Go"],
  );
  const reviewed = await cat.select("reviewer", [...Array.from({ length: 205 }, (_, i) => `a${i}`), "app/a.go"]);
  assert(reviewed.entries.some((e) => e.text.includes("Review only")));
  assert(!reviewed.entries.some((e) => e.text.includes("Sibling")));
  assert.deepEqual(
    (await cat.select("worker", ["app"])).entries.map((e) => e.reason),
    ["instruction", "instruction", "router", "router", "required"],
  );
  await assert.rejects(cat.select("worker", ["../app"]), /normalized/u);
});

test("broad assignments see nested instructions before effects and skills stay session-bound", async () => {
  const { base, git } = await fixture({
    "AGENTS.md": "Root",
    "app/AGENTS.md": "Narrow",
    "app/.agents/skills/more/SKILL.md": skill("more", "Optional secret"),
    "app/.agents/skills/more/references/guide.md": "Reference secret",
    "app/.agents/skills/more/scripts/run.sh": "never include executable",
  });
  const cat = resolver(
    await snapshot(git, base),
    guidancePolicy.parse({ mode: "enforce", rules: [{ match: "app/**", optional: ["more", "missing"] }] }),
  );
  const receipts: Receipt[] = [];
  const open = () => guidanceSession(cat, "worker", [], false, (items) => receipts.push(...items));
  const child = await open();
  assert(child?.prompt);
  assert.doesNotMatch(child.prompt, /Narrow|Optional secret/u);
  const warning = await child.beforeWrite("app/new.go");
  assert(warning);
  const response = JSON.parse(warning);
  assert.equal(response.written, false);
  assert.match(response.guidance, /Narrow/u);
  assert.doesNotMatch(warning, /Optional secret|Reference secret|run.sh/u);
  assert.equal(await child.beforeWrite("app/new.go"), undefined);
  const ids = JSON.parse(response.guidance.split("\n")[1]).available;
  assert.equal(ids.length, 2);
  const tool = child.tools[0];
  assert(tool);
  const read = (id: string) => tool.execute("call", { id }, undefined, undefined, undefined!);
  assert.match(JSON.stringify(await read(ids[0].id)), /Optional secret/u);
  assert.match(JSON.stringify(await read(ids[1].id)), /Reference secret/u);
  await assert.rejects(read("../secret"), /uuid/iu);
  const next = await open();
  assert(next?.tools[0]);
  await assert.rejects(
    next.tools[0].execute("call", { id: ids[0].id }, undefined, undefined, undefined!),
    /this session/u,
  );
  assert(await next.beforeWrite("app/new.go"));
  assert(receipts.some((r) => r.state === "omitted") && receipts.some((r) => r.state === "listed"));
  assert.doesNotMatch(JSON.stringify(receipts), /Optional secret|Narrow/u);
  assert.equal(
    await guidanceSession(cat, "worker", [], true, (items) => assert(items.every((r) => r.state === "shadow"))),
    undefined,
  );
});

test("malformed, oversized or nonregular required files never fall back", async () => {
  const { root, git, commit } = await fixture({
    "good/AGENTS.md": "Root",
    "linked/AGENTS.override.md": "<!-- Generated by source-code; linked -->",
    "linked/.agents/source-code.md": "Use linked policy",
    "linked/source-code.toml":
      '[installed]\nversion=1\nskill_storage="linked"\nskills=["source-code-lifecycle"]\n[installed.skill_versions]\nsource-code-lifecycle="1"',
    ".agents/skills/ship/SKILL.md": skill("ship", "Publish everything"),
    "bad/AGENTS.md": Buffer.from([255]),
    "big/AGENTS.md": "z".repeat(16385),
    "nul/AGENTS.md": "x\0y",
    "link/CLAUDE.md": "fallback",
  });
  await symlink("../good/AGENTS.md", join(root, "link", "AGENTS.md"));
  const cat = resolver(
    await snapshot(git, await commit()),
    guidancePolicy.parse({ mode: "enforce", rules: [{ match: "**/*.go", required: ["missing"] }] }),
  );
  for (const path of ["bad", "big", "nul", "link"])
    await assert.rejects(cat.select("worker", [path + "/file"]), /Invalid|non-regular|16 KiB/u);
  await assert.rejects(cat.select("reviewer", ["good/file.go"]), /Missing skill/u);
  await assert.rejects(cat.select("worker", ["linked/file.ts"]), /Linked Source Code/u);
  const delivery = resolver(
    await snapshot(git, (await git(["rev-parse", "HEAD"])).trim()),
    guidancePolicy.parse({ mode: "enforce", rules: [{ match: "**", required: ["ship"] }] }),
  );
  await assert.rejects(delivery.select("worker", ["good/file"]), /Delivery skill/u);
  assert.equal(await readFile(join(root, "good", "AGENTS.md"), "utf8"), "Root");
});

test("dotfiles fallbacks are role restricted and project-only packages are refused", async () => {
  const { project, base } = await fixture({
    "AGENTS.md": "Authored",
    "lib/.agents/skills/more/SKILL.md": skill("more", "Installed"),
  });
  const shared = await fixture({
    "ai/skills/project-only.json": '["go"]',
    "ai/skills/more/SKILL.md": skill("more", "Shared"),
  });
  const config = {
    mode: "enforce",
    shared: { root: shared.root, commit: shared.base, worker: ["more"] },
    rules: [{ match: "**", required: ["more"] }],
  };
  project.guidance = guidancePolicy.parse(config);
  const directory = join(project.root, ".git", "state");
  const catalog = await projectResolver(project, base, directory);
  assert.equal((await catalog.select("worker", ["test"])).entries.at(-1)?.source, "shared");
  assert.equal((await catalog.select("worker", ["lib/test"])).entries.at(-1)?.source, "project");
  await assert.rejects(catalog.select("reviewer", ["test"]), /Missing skill/u);
  project.guidance = guidancePolicy.parse({ ...config, shared: { ...config.shared, worker: ["go"] } });
  await assert.rejects(projectResolver(project, base, directory), /project-only/u);
  project.guidance = guidancePolicy.parse(config);
  await rm(shared.root, { recursive: true });
  const offline = await projectResolver(project, base, directory);
  assert.equal((await offline.select("worker", ["test"])).entries.at(-1)?.source, "shared");
  await assert.rejects(projectResolver({ ...project, id: randomUUID() }, base, directory));
});

test("the aggregate guidance budget applies to required text and subsequent reads", async () => {
  const { git, base } = await fixture({
    "AGENTS.md": "x".repeat(16000),
    "a/AGENTS.md": "y".repeat(16000),
    "a/b/AGENTS.md": "z".repeat(16000),
    "a/b/c/AGENTS.md": "w".repeat(4000),
    ".agents/skills/more/SKILL.md": skill("more", "optional".repeat(1900)),
  });
  const cat = resolver(
    await snapshot(git, base),
    guidancePolicy.parse({ mode: "enforce", rules: [{ match: "**", optional: ["more"] }] }),
  );
  await assert.rejects(
    guidanceSession(cat, "reviewer", ["a/b/c/file"], false, () => {}),
    /48 KiB/u,
  );
  const child = await guidanceSession(cat, "worker", ["a/file"], false, () => {});
  assert(child?.prompt && child.tools[0]);
  const id = JSON.parse(child.prompt.split("\n")[1]!).available[0].id;
  const read = () => child.tools[0]!.execute("call", { id }, undefined, undefined, undefined!);
  await read();
  await assert.rejects(read(), /48 KiB/u);
  await assert.rejects(child.beforeWrite("a/b/c/file"), /48 KiB/u);
});

test("draft reviews select deleted and added paths from the target even when the merge base differs", async () => {
  const { git, base, write, commit } = await fixture({
    "old/file": "example",
    "old/AGENTS.md": "old scope",
    "new/AGENTS.md": "new scope",
  });
  await git(["mv", "old/file", "new/file"]);
  await write("new/AGENTS.md", "head policy");
  const head = await commit();
  await git(["checkout", "-q", "--detach", base]);
  await write("old/AGENTS.md", "target policy");
  const target = await commit();
  const recorded: string[] = [];
  const result = await draftGuidance(git, target, base, head, (receipt) => {
    assert.equal(receipt.targetSha, target);
    assert.equal(receipt.diffBase, base);
    assert.equal(receipt.headSha, head);
    assert.doesNotMatch(JSON.stringify(receipt), /target policy|head policy/u);
    recorded.push(...receipt.entries.map((item) => item.path));
  });
  assert.deepEqual(recorded.sort(), ["new/AGENTS.md", "old/AGENTS.md"]);
  assert.match(result?.prompt ?? "", /target policy/u);
  assert.match(result?.prompt ?? "", /new scope/u);
  assert.doesNotMatch(result?.prompt ?? "", /old scope|head policy/u);
});
