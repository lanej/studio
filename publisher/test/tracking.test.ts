import { present } from "./support/present.js";
import { ReviewState } from "../src/tracking/states.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/coordinator/store.js";
import { DatabaseSync } from "node:sqlite";
import { ActionState, DeliveryState, type ObservationInput } from "../src/tracking/types.js";
import { defaultTrackingConfig } from "../src/tracking/config.js";
import { verifyRepositoryRename } from "../src/tracking/repository-renames.js";

const target = { harness: "codex", endpoint: "local", sessionId: "thread-one" };
const url = "https://github.com/owner/repo/pull/1";
const observation = (patch: Partial<ObservationInput> = {}): ObservationInput => ({
  observedAt: 1234,
  headSha: "head1",
  baseSha: "base1",
  lifecycle: "open",
  mergeability: "conflicting",
  checks: { state: "complete", value: [] },
  reviews: { state: "complete", value: [] },
  ...patch,
});

test("a verified repository rename moves the tracked URL while preserving ownership and history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "publisher-repository-rename-"));
  const renamed = "https://github.com/owner/publisher/pull/1";
  const observedPaths: string[] = [];
  const rename = await verifyRepositoryRename("owner/repo", "owner/publisher", 42, ({ path }) => {
    observedPaths.push(path);

    return Promise.resolve({
      status: 200,
      headers: new Map(),
      body: '{"id":42,"full_name":"owner/publisher"}',
    });
  });
  let store = new Store(dir);
  try {
    const original = store.tracking.track(url, target);
    store.tracking.track("https://github.com/owner/repo/pull/2", target);
    store.tracking.observe(original.id, observation(), defaultTrackingConfig());
    const originalAction = store.tracking.actions(original.id)[0];
    assert(originalAction);
    const description = { description: "Depends on #2" };
    store.merging.scan({ ...original, observation: description });
    const reference = store.merging.refs(original.id)[0];
    assert(reference);
    const dismissed = store.merging.decide(reference.id, original.ownerAgentId, "dismissed");
    assert.equal(store.tracking.migrateRepository(rename), 2);
    store.close();
    store = new Store(dir);
    assert.deepEqual(observedPaths, ["/repos/owner/publisher", "/repos/owner/repo"]);
    assert.equal(store.tracking.pr(url).url, renamed);
    assert.equal(store.tracking.pr(renamed).id, original.id);
    assert.equal(store.tracking.pr(renamed).ownerAgentId, original.ownerAgentId);
    assert.equal(store.tracking.pr(renamed).observation?.headSha, "head1");
    assert.deepEqual(store.tracking.action(originalAction.id), originalAction);
    store.merging.scan({ ...store.tracking.prContext(renamed), observation: description });
    assert.deepEqual(store.merging.refs(original.id), [dismissed]);
    const upstream = "https://github.com/owner/publisher/pull/2";
    const dependency = store.merging.confirm(
      renamed,
      upstream,
      original.ownerAgentId,
      "Required",
      reference.id,
    );
    assert.equal(dependency.prerequisiteId, store.tracking.pr(upstream).id);
    assert.equal(dependency.referenceId, reference.id);
    assert.throws(
      () => store.tracking.track(renamed, { ...target, sessionId: "other-owner" }),
      /another owner/,
    );
    assert.throws(() => store.tracking.track(url, target), /Enroll with the current URL/);
    assert.throws(
      () => store.tracking.track("https://github.com/owner/repo/pull/3", target),
      /Enroll with the current URL/,
    );
    assert.throws(
      () => store.tracking.pr("https://github.com/owner/repo/pull/3"),
      /Tracked PR not found/,
    );
    assert.equal(store.tracking.migrateRepository(rename), 0);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("repository migration rejects a different GitHub identity and rolls back an enrollment collision", async () => {
  await assert.rejects(
    verifyRepositoryRename("owner/repo", "owner/publisher", 42, () =>
      Promise.resolve({
        status: 200,
        headers: new Map(),
        body: '{"id":43,"full_name":"owner/publisher"}',
      }),
    ),
    /did not confirm/,
  );
  const dir = await mkdtemp(join(tmpdir(), "publisher-repository-collision-"));
  const store = new Store(dir);
  try {
    const original = store.tracking.track(url, target);
    const renamed = store.tracking.track("https://github.com/owner/publisher/pull/1", {
      ...target,
      sessionId: "other-owner",
    });
    assert.throws(
      () =>
        store.tracking.migrateRepository({
          from: "owner/repo",
          to: "owner/publisher",
          repositoryId: 42,
        }),
      /ownership collision/,
    );
    assert.equal(store.tracking.pr(url).id, original.id);
    assert.equal(store.tracking.pr(renamed.url).id, renamed.id);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("repository migration preserves the merge gate when a managed issue links the old URL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "publisher-repository-issue-"));
  const store = new Store(dir);
  const db = new DatabaseSync(join(dir, "jobs.sqlite"));
  try {
    const original = store.tracking.track(url, target);
    db.prepare("INSERT INTO managed_issues (id,identity,data) VALUES(?,?,?)").run(
      "managed-issue",
      "fixture",
      JSON.stringify({ prUrl: url }),
    );
    assert.throws(
      () =>
        store.tracking.migrateRepository({
          from: "owner/repo",
          to: "owner/publisher",
          repositoryId: 42,
        }),
      /Managed issues still refer to this repository/,
    );
    assert.equal(store.tracking.pr(original.id).url, url);
  } finally {
    db.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("PR point reads retain fresh observations without decoding unrelated history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "octo-pr-read-"));
  const store = new Store(dir),
    config = defaultTrackingConfig();
  const db = new DatabaseSync(join(dir, "jobs.sqlite"));
  try {
    const selected = store.tracking.track(url, target);
    const other = store.tracking.track("https://github.com/owner/repo/pull/2", target);
    assert.equal(store.tracking.pr(selected.id).observation, undefined);
    store.tracking.observe(selected.id, observation(), config);
    assert.equal(store.tracking.pr(url).observation?.headSha, "head1");
    assert.equal(store.tracking.observationHead(selected.id), "head1");
    store.tracking.observe(selected.id, observation({ headSha: "head2" }), config);
    store.tracking.observe(other.id, observation({ description: "Related to #1" }), config);
    assert.equal(store.tracking.actions(selected.id).length, 2);
    assert.equal(store.tracking.actions(other.id).length, 1);
    const action = store.tracking
      .actions(selected.id)
      .find((value) => value.prId === selected.id && value.progress.state === ActionState.Open);
    assert(action !== undefined);
    const prefix = action.id.replaceAll("-", "").slice(0, 8).toUpperCase();
    assert.deepEqual(store.tracking.action(prefix), action);
    store.tracking.progress(action.id, selected.ownerAgentId, false);
    assert.equal(store.tracking.action(action.id).progress.state, ActionState.Acknowledged);
    assert.equal(store.tracking.action(prefix).progress.state, ActionState.Acknowledged);
    assert.throws(() => store.tracking.action("missing"), /Action not found/);
    db.prepare("UPDATE pr_observations SET checks_json=? WHERE pr_id=?").run(
      JSON.stringify({ state: "complete", value: false }),
      other.id,
    );
    assert.equal(store.tracking.pr(selected.id).observation?.headSha, "head2");
    assert.equal(store.tracking.observationHead(selected.id), "head2");
    assert.deepEqual(store.tracking.pr(url), store.tracking.pr(selected.id));
    assert.throws(() => store.tracking.pr("missing"), /Tracked PR not found/);
    assert.throws(() => store.tracking.pr(other.id));
    assert.equal(store.tracking.referenceObservation(other.id)?.description, "Related to #1");
    assert.deepEqual(
      store.tracking.unfinishedActions().map((value) => value.progress.state),
      [ActionState.Acknowledged, ActionState.Open],
    );
    db.prepare("UPDATE pr_observations SET feedback_json=? WHERE pr_id=?").run(
      JSON.stringify({ state: "complete", value: false }),
      other.id,
    );
    assert.throws(() => store.tracking.referenceObservation(other.id));

    db.prepare(
      "UPDATE tracked_prs SET tracking_state='archived',tracking_epoch=tracking_epoch+1 WHERE id=?",
    ).run(other.id);
    const contexts = store.tracking.prContexts();
    const context = contexts.find((value) => value.id === other.id);
    assert(context !== undefined);
    assert.equal(context.state, "archived");
    assert.equal(context.enabled, true);
    assert.equal(context.trackingEpoch, 1);
    assert.equal("observation" in context, false);
    assert.equal(
      contexts.some((value) => value.id === selected.id),
      true,
    );
    assert.deepEqual(store.tracking.prContext(other.id), context);
    assert.deepEqual(
      store.tracking.prContext(url),
      contexts.find((value) => value.id === selected.id),
    );
    assert.throws(() => store.tracking.prContext("missing"), /Tracked PR not found/);
    assert.throws(() => store.tracking.prs());
  } finally {
    db.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("PR identity lookup preserves earliest-row matches across ID and URL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "octo-pr-identity-"));
  const store = new Store(dir);
  const db = new DatabaseSync(join(dir, "jobs.sqlite"));
  try {
    const first = store.tracking.track(url, target);
    const second = store.tracking.track("https://github.com/owner/repo/pull/2", target);
    db.prepare("UPDATE tracked_prs SET url=? WHERE id=?").run(second.id, first.id);
    assert.equal(store.tracking.pr(second.id).id, first.id);
    assert.equal(store.tracking.prContext(second.id).id, first.id);
    db.prepare("UPDATE tracked_prs SET url=? WHERE id=?").run(url, first.id);
    assert.equal(store.tracking.pr(second.id).id, second.id);
    db.prepare("UPDATE tracked_prs SET url=? WHERE id=?").run(first.id, second.id);
    assert.equal(store.tracking.pr(first.id).id, first.id);
    assert.equal(store.tracking.prContext(first.id).id, first.id);
  } finally {
    db.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("tracking preserves jobs across migration and restart, blocker episodes and ownership", async () => {
  const dir = await mkdtemp(join(tmpdir(), "octo-tracking-"));
  let store = new Store(dir, () => 2000);
  const config = defaultTrackingConfig();
  try {
    const job = store.submit({ kind: "resolve_conflict" }, "old-job");
    const p = store.tracking.track(url, target);
    assert.equal(store.tracking.track(url, target).id, p.id);
    assert.throws(
      () => store.tracking.track(url, { ...target, sessionId: "other" }),
      /another owner/,
    );
    store.tracking.observe(p.id, observation(), config);
    store.tracking.observe(p.id, observation(), config);
    assert.equal(store.tracking.actions().length, 1);
    assert.equal(store.tracking.deliveries().length, 1);
    const action = present(store.tracking.actions()[0]);
    assert.throws(() => store.tracking.progress(action.id, "wrong", false), /another agent/);
    assert.throws(() => store.tracking.progress(action.id, p.ownerAgentId, true), /Acknowledge/);
    store.tracking.progress(action.id, p.ownerAgentId, false);
    store.tracking.progress(action.id, p.ownerAgentId, true);
    const owner = store.tracking.assign(p.id, {
      ...target,
      sessionId: "thread-two",
    });
    assert.equal(store.tracking.action(action.id).progress.state, ActionState.Open);
    assert.notEqual(owner.ownerAgentId, p.ownerAgentId);
    store.tracking.observe(
      p.id,
      observation({
        mergeability: "unknown",
        checks: { state: "unavailable", reason: "offline" },
      }),
      config,
    );
    assert.equal(store.tracking.action(action.id).progress.state, ActionState.Open);
    store.tracking.observe(p.id, observation({ mergeability: "mergeable" }), config);
    assert.equal(store.tracking.action(action.id).progress.state, ActionState.Resolved);
    store.tracking.observe(p.id, observation(), config);
    assert.equal(store.tracking.actions().length, 2);
    store.close();
    store = new Store(dir, () => 3000);
    assert.equal(store.get(job.id).requestId, "old-job");
    assert.equal(store.tracking.actions().length, 2);
    assert.equal(store.tracking.pr(p.id).originAgentId, p.ownerAgentId);
    store.tracking.untrack(p.id);
    assert(store.tracking.deliveries().every((d) => d.progress.state === DeliveryState.Cancelled));
    assert.equal(store.tracking.track(url, { ...target, sessionId: "thread-two" }).enabled, true);
    assert(store.eventsSince(0).some((e) => e.prId === p.id && e.kind === "action_opened"));
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("check reruns and effective reviews retain uncertainty and do not resolve on a push", async () => {
  const dir = await mkdtemp(join(tmpdir(), "octo-policy-"));
  const store = new Store(dir);
  const config = defaultTrackingConfig();
  try {
    const p = store.tracking.track(url, target);
    const c = {
      id: "run:1",
      key: "run:lint",
      name: "lint",
      headSha: "head1",
      status: "completed",
      conclusion: "failure",
      at: 10,
      url,
    };
    const review = {
      id: "r1",
      author: "alice",
      headSha: "head1",
      state: ReviewState.ChangesRequested,
      at: 10,
      url,
    };
    store.tracking.observe(
      p.id,
      observation({
        mergeability: "mergeable",
        checks: { state: "complete", value: [c] },
        reviews: { state: "complete", value: [review] },
      }),
      config,
    );
    assert.equal(store.tracking.actions().length, 2);
    store.tracking.observe(
      p.id,
      observation({
        mergeability: "mergeable",
        checks: {
          state: "partial",
          reason: "truncated",
          value: [{ ...c, conclusion: "success" }],
        },
        reviews: { state: "complete", value: [review] },
      }),
      config,
    );
    assert(store.tracking.actions().every((a) => a.progress.state === ActionState.Open));
    store.tracking.observe(
      p.id,
      observation({
        headSha: "head2",
        mergeability: "mergeable",
        reviews: { state: "complete", value: [review] },
      }),
      config,
    );
    assert.equal(
      present(store.tracking.actions().find((a) => a.blocker.kind === "check_failed")).progress
        .state,
      ActionState.Superseded,
    );
    assert.equal(
      present(store.tracking.actions().find((a) => a.blocker.kind === "changes_requested")).progress
        .state,
      ActionState.Open,
    );
    store.tracking.observe(
      p.id,
      observation({
        headSha: "head2",
        mergeability: "mergeable",
        reviews: {
          state: "complete",
          value: [review, { ...review, id: "r2", state: ReviewState.Approved, at: 20 }],
        },
      }),
      config,
    );
    assert.equal(
      present(store.tracking.actions().find((a) => a.blocker.kind === "changes_requested")).progress
        .state,
      ActionState.Resolved,
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("incomplete check and review histories do not create falsely effective blockers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "octo-partial-"));
  const store = new Store(dir);
  const config = defaultTrackingConfig();
  try {
    const p = store.tracking.track(url, target);
    store.tracking.observe(
      p.id,
      observation({
        mergeability: "unknown",
        checks: {
          state: "partial",
          reason: "later page failed",
          value: [
            {
              id: "old",
              key: "lint",
              name: "lint",
              headSha: "head1",
              status: "completed",
              conclusion: "failure",
              at: 1,
              url,
            },
          ],
        },
        reviews: {
          state: "partial",
          reason: "approval may be on missing page",
          value: [
            {
              id: "old-review",
              author: "alice",
              headSha: "head1",
              state: ReviewState.ChangesRequested,
              at: 1,
              url,
            },
          ],
        },
      }),
      config,
    );
    assert.equal(store.tracking.actions().length, 0);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
