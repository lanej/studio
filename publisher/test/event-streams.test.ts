import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleApplication } from "../src/application/composition.js";
import type { ApplicationOptions } from "../src/application/options.js";
import { WorkScheduler } from "../src/scheduling/work.js";
import { Store } from "../src/coordinator/store.js";
import { defaultTrackingConfig, loadTrackingConfig } from "../src/tracking/config.js";
import { EventStreamService } from "../src/tracking/event-streams.js";
import {
  GitHubEventsUnavailableError,
  type PullRequestEventListener,
} from "../src/tracking/github-events.js";
import { TrackingService } from "../src/tracking/service.js";
import type { ObservationInput } from "../src/tracking/types.js";

const url = "https://github.com/owner/repo/pull/1";
const owner = { harness: "codex", endpoint: "local", sessionId: "event-stream-owner" };
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const observation = (head: string): ObservationInput => ({
  observedAt: 1,
  headSha: head,
  baseSha: "base",
  targetBase: { ref: "main", sha: "base" },
  lifecycle: "open",
  mergeability: "mergeable",
  checks: { state: "complete", value: [] },
  reviews: { state: "complete", value: [] },
  feedback: { state: "complete", value: [] },
  workflows: { state: "complete", value: [] },
});

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!condition() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

// Event ingestion uses the assembled services and input routing without opening the independent HTTP transport.
async function eventApplication(directory: string, options: ApplicationOptions) {
  const app = await assembleApplication(directory, options);
  const scheduler = new WorkScheduler();

  return {
    ...app,
    start() {
      app.services.start(scheduler);
      scheduler.start();
    },
    async close() {
      scheduler.stop();
      await app.runtime.close();
      await scheduler.close();
    },
  };
}

function heldListener() {
  const connections: Array<{ url: string; hint: () => void; signal: AbortSignal }> = [];
  const listen: PullRequestEventListener = (resource, hint, signal) => {
    connections.push({ url: resource, hint, signal });

    return new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
      } else {
        signal.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      }
    });
  };
  return { connections, listen };
}

test("application event hints refresh stored evidence and listener lifetime follows tracking", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-event-application-"));
  const source = heldListener();
  const config = defaultTrackingConfig();
  config.eventStreams = true;
  let head = "initial-head";
  const app = await eventApplication(directory, {
    trackingConfig: config,
    pullRequestEventListener: source.listen,
    trackingOptions: { read: () => Promise.resolve(observation(head)) },
  });
  try {
    const pr = app.services.tracking.track(url, owner);
    app.start();
    await until(
      () => source.connections.length === 1 && app.store.tracking.observationHead(pr.id) === head,
    );
    const connection = source.connections[0];
    assert(connection !== undefined, "startup must attach a listener to the tracked PR");
    assert.equal(connection.url, url);
    assert.equal(app.store.tracking.observationHead(pr.id), "initial-head");

    head = "changed-before-attach";
    connection.hint();
    await until(() => app.store.tracking.observationHead(pr.id) === head);
    assert.equal(app.store.tracking.observationHead(pr.id), "changed-before-attach");
    head = "changed-by-review";
    connection.hint();
    connection.hint();
    await until(() => app.store.tracking.observationHead(pr.id) === head);
    assert.equal(app.store.tracking.observationHead(pr.id), "changed-by-review");

    app.store.tracking.untrack(pr.id);
    await until(() => connection.signal.aborted);
    assert.equal(connection.signal.aborted, true, "untracking must close the event stream");
    head = "late-untracked-event";
    connection.hint();
    await settle();
    assert.equal(app.store.tracking.observationHead(pr.id), "changed-by-review");
  } finally {
    await app.close();
    assert(source.connections.every((connection) => connection.signal.aborted));
    await rm(directory, { recursive: true, force: true });
  }
});

test("event streams default on, respect opt-out, and join active listeners at shutdown", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-event-config-"));
  const path = join(directory, "config.json");
  try {
    await writeFile(path, "{}");
    assert.equal(loadTrackingConfig(path).eventStreams, true);
    for (const enabled of [false, true]) {
      await writeFile(path, JSON.stringify({ eventStreams: enabled }));
      assert.equal(loadTrackingConfig(path).eventStreams, enabled);
    }
    await writeFile(path, JSON.stringify({ eventStreams: "true" }));
    assert.throws(() => loadTrackingConfig(path), /Invalid event streams configuration/u);
    const source = heldListener();
    const config = { ...defaultTrackingConfig(), eventStreams: false };
    const app = await eventApplication(join(directory, "disabled"), {
      trackingConfig: config,
      pullRequestEventListener: source.listen,
      trackingOptions: { read: () => Promise.resolve(observation("poll-only")) },
    });
    try {
      const pr = app.services.tracking.track(url, owner);
      app.start();
      await until(() => app.store.tracking.observationHead(pr.id) === "poll-only");
      assert.equal(app.store.tracking.observationHead(pr.id), "poll-only");
      assert.equal(source.connections.length, 0);
    } finally {
      await app.close();
    }

    const active = await eventApplication(join(directory, "enabled"), {
      trackingConfig: defaultTrackingConfig(),
      pullRequestEventListener: source.listen,
      trackingOptions: { read: () => Promise.resolve(observation("active")) },
    });
    try {
      active.services.tracking.track(url, owner);
      active.start();
      await until(() => source.connections.length === 1);
      assert.equal(source.connections.length, 1);
    } finally {
      await active.close();
    }
    assert.equal(source.connections[0]?.signal.aborted, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("attachments followed by disconnects back off while ordinary polling and cooldowns remain effective", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-event-retry-"));
  let now = 0;
  let attempts = 0;
  let notBefore = 0;
  const store = new Store(directory, () => now);
  const config = defaultTrackingConfig();
  config.eventStreams = true;
  const pr = store.tracking.track(url, owner);
  const tracking = new TrackingService(store.tracking, config, () => now, {
    read: () => Promise.resolve(observation(`polled-at-${String(now)}`)),
  });
  const reports: string[] = [];
  const streams = new EventStreamService(tracking, () => now, {
    listen: (_url, hint) => {
      attempts++;
      hint();
      return Promise.reject(new Error("Connection interrupted"));
    },
    notBefore: () => notBefore,
    report: (_kind, detail) => {
      reports.push(detail);
    },
  });
  try {
    streams.tick();
    tracking.tick();
    await settle();
    assert.equal(attempts, 1);
    assert.equal(store.tracking.observationHead(pr.id), "polled-at-0");
    now = 29999;
    assert.equal(streams.tick(), 30000);
    assert.equal(attempts, 1);
    now = 30000;
    streams.tick();
    await settle();
    assert.equal(attempts, 2);
    now = 60000;
    tracking.tick();
    await settle();
    assert.equal(store.tracking.observationHead(pr.id), "polled-at-60000");
    const nextRetry = streams.tick();
    await settle();
    assert.equal(nextRetry, 90000, "a successful handshake alone must not reset reconnect backoff");
    notBefore = 120000;
    assert.equal(streams.tick(), 120000);
    now = 120000;
    streams.tick();
    await settle();
    assert.equal(attempts, 3);
    assert.equal(reports.length, 1, "identical retry failures should not flood Activity");
  } finally {
    await streams.close();
    await tracking.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("unavailable Event Streams stop subscription attempts and preserve polling", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-event-unavailable-"));
  let now = 0;
  let attempts = 0;
  const store = new Store(directory, () => now);
  const config = defaultTrackingConfig();
  config.eventStreams = true;
  const pr = store.tracking.track(url, owner);
  const tracking = new TrackingService(store.tracking, config, () => now, {
    read: () => Promise.resolve(observation("polling-survived")),
  });
  const reports: string[] = [];
  const streams = new EventStreamService(tracking, () => now, {
    listen: () => {
      attempts++;

      return Promise.reject(
        new GitHubEventsUnavailableError("Event Streams is not enabled for this account"),
      );
    },
    report: (_kind, detail) => {
      reports.push(detail);
    },
  });
  try {
    streams.tick();
    await settle();
    now = 3600000;
    assert.equal(streams.tick(), undefined);
    tracking.tick();
    await settle();
    assert.equal(attempts, 1);
    assert.equal(store.tracking.observationHead(pr.id), "polling-survived");
    assert.match(reports.join("\n"), /polling remains active/u);
  } finally {
    await streams.close();
    await tracking.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a forbidden PR stops only its listener while other PRs receive events and polling continues", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-event-access-"));
  let now = 0;
  const store = new Store(directory, () => now);
  const config = defaultTrackingConfig();
  config.eventStreams = true;
  const forbidden = store.tracking.track(url, owner);
  const availableUrl = "https://github.com/owner/repo/pull/2";
  store.tracking.track(availableUrl, owner);
  const tracking = new TrackingService(store.tracking, config, () => now, {
    read: () => Promise.resolve(observation("polling-survived")),
  });
  const available = heldListener();
  let failures = 0;
  const streams = new EventStreamService(tracking, () => now, {
    listen: (resource, hint, signal) => {
      if (resource === url) {
        failures++;
        return Promise.reject(new GitHubEventsUnavailableError("Forbidden", "resource"));
      }

      return available.listen(resource, hint, signal);
    },
  });
  try {
    streams.tick();
    await settle();
    now = 2000;
    streams.tick();
    await settle();
    assert.equal(available.connections[0]?.url, availableUrl);
    now = 3600000;
    streams.tick();
    tracking.tick();
    await settle();
    assert.equal(
      failures,
      1,
      "resource access denial must not retry until eligibility changes or restart",
    );
    assert.equal(available.connections[0].signal.aborted, false);
    assert.equal(store.tracking.observationHead(forbidden.id), "polling-survived");
  } finally {
    await streams.close();
    await tracking.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("subscription admission is paced, bounded and releases capacity when tracking ends", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-event-capacity-"));
  let now = 0;
  const store = new Store(directory, () => now);
  const config = defaultTrackingConfig();
  config.eventStreams = true;
  const tracking = new TrackingService(store.tracking, config, () => now);
  const source = heldListener();
  const streams = new EventStreamService(tracking, () => now, { listen: source.listen });
  try {
    for (let number = 1; number <= 21; number++) {
      store.tracking.track(`https://github.com/owner/repo/pull/${String(number)}`, owner);
    }
    assert.equal(streams.tick(), 2000);
    await settle();
    assert.equal(source.connections.length, 1);
    for (let index = 1; index < 20; index++) {
      now = index * 2000;
      streams.tick();
      await settle();
    }
    assert.equal(source.connections.length, 20);
    now += 2000;
    assert.equal(streams.tick(), undefined);
    assert.equal(source.connections.length, 20);
    store.tracking.untrack(url);
    streams.tick();
    await settle();
    streams.tick();
    await settle();
    assert.equal(source.connections.length, 21);
    assert.equal(source.connections[20]?.url, "https://github.com/owner/repo/pull/21");
    assert.equal(source.connections.filter((connection) => !connection.signal.aborted).length, 20);
  } finally {
    await streams.close();
    await tracking.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("unconfirmed stream cleanup prevents successful coordinator cleanup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-event-cleanup-"));
  const store = new Store(directory);
  const config = defaultTrackingConfig();
  config.eventStreams = true;
  store.tracking.track(url, owner);
  const tracking = new TrackingService(store.tracking, config);
  const streams = new EventStreamService(tracking, Date.now, {
    listen: (_url, _hint, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            reject(new Error("Stream closure is unconfirmed"));
          },
          { once: true },
        );
      }),
  });
  try {
    streams.tick();
    await settle();
    await assert.rejects(streams.close(), /Event listener cleanup could not be confirmed/u);
    assert.equal(streams.tick(), undefined);
  } finally {
    await tracking.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
