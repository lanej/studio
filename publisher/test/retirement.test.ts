import { rejects } from "node:assert/strict";
import { GitHubReads, GitHubRateLimitError } from "../src/github/reads.js";
import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { Store } from "../src/coordinator/store.js";
import { defaultTrackingConfig } from "../src/tracking/config.js";
import { TrackingService } from "../src/tracking/service.js";
import { TrackingState, ArchiveReason } from "../src/tracking/retirement.js";
import { CheckWatchState } from "../src/tracking/checks.js";
import { NotificationService } from "../src/tracking/notifications.js";
import {
  githubNotificationReader,
  parseNotificationResponse,
  notificationAccessError,
  type NotificationPage,
  type NotificationReader,
} from "../src/tracking/notification-reader.js";
import { feedbackRevision } from "../src/tracking/feedback.js";
import { renderDigest } from "../src/notifications/render.js";
import { ActionState } from "../src/tracking/types.js";
import type { ObservationInput } from "../src/tracking/types.js";

const owner = { harness: "codex", endpoint: "local", sessionId: "owner" };
const url = "https://github.com/owner/repo/pull/1";

function observation(
  at: number,
  lifecycle: "open" | "closed" = "open",
  status = "completed",
): ObservationInput {
  return {
    observedAt: at,
    headSha: "a".repeat(40),
    baseSha: "base",
    lifecycle,
    mergeability: "mergeable",
    checks: {
      state: "complete",
      value: [
        {
          id: "run1",
          key: "ci",
          name: "CI",
          headSha: "a".repeat(40),
          status,
          conclusion: status === "completed" ? "failure" : "",
          at,
          url: "https://github.com/owner/repo/actions/runs/123",
        },
      ],
    },
    workflows: { state: "complete", value: [] },
    reviews: { state: "complete", value: [] },
  };
}

async function fixture() {
  const directory = await mkdtemp("/tmp/om-retire-");
  let now = 1000;
  const config = defaultTrackingConfig();
  let store = new Store(directory, () => now);

  return {
    directory,
    config,
    get store() {
      return store;
    },
    get now() {
      return now;
    },
    advance(ms: number) {
      now += ms;
    },
    reopen() {
      store.close();
      store = new Store(directory, () => now);
    },
    async close() {
      store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("closed PR drains, archives after a final refresh and retains unread final failure", async () => {
  const f = await fixture();
  try {
    const pr = f.store.tracking.track(url, owner);
    f.store.tracking.observe(pr.id, observation(f.now, "open", "in_progress"), f.config);
    f.store.tracking.observe(pr.id, observation(f.now, "closed"), f.config);
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Draining);
    const delivery = f.store.tracking.deliveries().at(-1);
    if (delivery === undefined) {
      throw new Error("No final failure");
    }

    const inbox = f.store.tracking.inbox;
    const action = f.store.tracking.action(delivery.actionId);
    const notice = f.store.tracking.noticeForAction(action, delivery.recipientAgentId);
    inbox.freezeNotice(delivery.id, notice);
    const direct = inbox.render(delivery.id, notice);
    inbox.record(delivery.id, direct);
    const message = inbox.get(delivery.id);
    if (message === undefined) {
      throw new Error("Missing final failure notice");
    }

    const expected = `Checks failed · [owner/repo #1](${url})`;
    expect(direct).toBe(expected);
    expect(renderDigest([message]).body).toBe(expected);
    f.store.tracking.observe(pr.id, observation(f.now, "closed"), f.config);
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Archived);
    expect(f.store.tracking.pr(pr.id).archiveReason).toBe(ArchiveReason.Settled);
    expect(f.store.tracking.inbox.get(delivery.id)?.applicable).toBe(true);
    f.reopen();
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Archived);
    expect(f.store.tracking.inbox.get(delivery.id)?.acknowledgedAt).toBeUndefined();
  } finally {
    await f.close();
  }
});
test("deadline survives restart, expires unresolved watches, and fences an old read", async () => {
  const f = await fixture();
  try {
    const pr = f.store.tracking.track(url, owner);
    f.store.tracking.observe(pr.id, observation(f.now, "open", "in_progress"), f.config);
    f.store.tracking.observe(pr.id, observation(f.now, "closed", "in_progress"), f.config);
    const before = f.store.tracking.pr(pr.id);
    f.advance(1000);
    f.store.tracking.observe(pr.id, observation(f.now, "closed", "in_progress"), f.config);
    expect(f.store.tracking.pr(pr.id).drainDeadlineAt).toBe(before.drainDeadlineAt);
    f.reopen();
    f.advance(86400000);
    f.store.tracking.retirement.expire();
    expect(f.store.tracking.pr(pr.id).archiveReason).toBe(ArchiveReason.Deadline);
    expect(f.store.tracking.checks.list(pr.id)[0]?.state).toBe(CheckWatchState.Expired);
    f.store.tracking.observe(pr.id, observation(f.now), f.config, before.trackingEpoch);
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Archived);
    f.store.tracking.observe(pr.id, observation(f.now), f.config);
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Watching);
    expect(f.store.tracking.checks.list(pr.id).at(-1)?.generation).toBe(2);
  } finally {
    await f.close();
  }
});
test("notification cursor and queued refresh survive restart without reenrolling unknown or disabled PRs", async () => {
  const f = await fixture();
  let service: NotificationService | undefined, tracking: TrackingService | undefined;
  try {
    const pr = f.store.tracking.track(url, owner);
    f.store.tracking.observe(pr.id, observation(f.now, "closed"), f.config);
    f.store.tracking.observe(pr.id, observation(f.now, "closed"), f.config);
    const page: NotificationPage = {
      updates: [
        { id: "1", updatedAt: 1000, prUrl: url },
        {
          id: "2",
          updatedAt: 1000,
          prUrl: "https://github.com/owner/repo/pull/999",
        },
      ],
      more: true,
      notModified: false,
      pollSeconds: 60,
      serverTime: 1000,
      lastModified: "date",
    };
    f.store.notifications.page("github.com/owner", page);
    expect(f.store.notifications.cursor("github.com/owner").page).toBe(2);
    f.reopen();
    expect(f.store.notifications.pending()).toHaveLength(1);
    let reads = 0;
    tracking = new TrackingService(f.store.tracking, f.config, () => f.now, {
      read: () => {
        reads++;
        return Promise.resolve(observation(f.now));
      },
    });
    const reader: NotificationReader = {
      identity: () => Promise.resolve("github.com/owner"),
      page: () => Promise.resolve({ ...page, updates: [], more: false }),
    };
    service = new NotificationService(f.store.notifications, tracking, () => f.now, reader);
    await service.flush();
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Watching);
    expect(f.store.tracking.pr(pr.id).ownerAgentId).toBe(pr.ownerAgentId);
    expect(f.store.tracking.prs()).toHaveLength(1);
    expect(reads).toBe(1);
    f.store.tracking.untrack(pr.id);
    f.store.notifications.page("github.com/owner", { ...page, more: false });
    await service.flush();
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Disabled);
    expect(reads).toBe(1);
  } finally {
    await service?.close();
    await tracking?.close();
    await f.close();
  }
});
test("notifications retain cursor on failure, honor conditional reads and reject untrusted subjects", () => {
  const parsed = parseNotificationResponse(
    "HTTP/2.0 200 OK\r\nX-Poll-Interval: 120\r\nLast-Modified: stamp\r\n\r\n" +
      JSON.stringify([
        {
          id: "1",
          updated_at: "2026-01-01T00:00:00Z",
          subject: {
            type: "PullRequest",
            url: "https://evil.example/repos/owner/repo/pulls/1",
          },
        },
      ]),
  );
  expect(parsed.pollSeconds).toBe(120);
  expect(parsed.updates[0]?.prUrl).toBeUndefined();
  expect(
    parseNotificationResponse("HTTP/2.0 304 Not Modified\nX-Poll-Interval: 60\n\n").notModified,
  ).toBe(true);
  expect(() => parseNotificationResponse("HTTP/2.0 200 OK\n\n{}")).toThrow();
});
test("failed notification pagination resumes its cursor, deduplicates updates and respects rate backoff", async () => {
  const f = await fixture();
  let service: NotificationService | undefined, tracking: TrackingService | undefined;
  try {
    const pr = f.store.tracking.track(url, owner);
    for (let i = 0; i < 2; i++) {
      f.store.tracking.observe(pr.id, observation(f.now, "closed"), f.config);
    }
    let fail = true;
    const pages: number[] = [];
    tracking = new TrackingService(f.store.tracking, f.config, () => f.now, {
      read: () =>
        fail
          ? Promise.reject(new Error("PR metadata offline"))
          : Promise.resolve(observation(f.now, "closed")),
    });
    const reader: NotificationReader = {
      identity: () => Promise.resolve("github.com/owner"),
      page: (query) => {
        pages.push(query.page);
        if (query.page === 2 && fail) {
          return Promise.reject(new Error("Page unavailable"));
        }

        return Promise.resolve({
          updates: [{ id: "thread", updatedAt: 1000, prUrl: url }],
          more: query.page === 1,
          notModified: false,
          pollSeconds: 120,
          lastModified: "stamp",
          serverTime: 1000,
        });
      },
    };
    service = new NotificationService(f.store.notifications, tracking, () => f.now, reader);
    await service.flush();
    expect(f.store.notifications.cursor("github.com/owner").page).toBe(2);
    expect(f.store.notifications.pending()).toHaveLength(0);
    expect(f.store.notifications.status().lastError).toBeDefined();
    f.advance(61000);
    fail = false;
    await service.flush();
    expect(pages).toEqual([1, 2, 2]);
    expect(f.store.notifications.cursor("github.com/owner").page).toBe(1);
    expect(f.store.notifications.cursor("github.com/owner").lastModified).toBe("stamp");
    expect(f.store.notifications.status().nextPollAt).toBe(f.now + 120000);
    expect(f.store.notifications.status().lastError).toBeUndefined();
    f.store.notifications.page("github.com/owner", {
      updates: [{ id: "thread", updatedAt: 1000, prUrl: url }],
      more: false,
      notModified: false,
      pollSeconds: 60,
    });
    expect(f.store.notifications.pending()).toHaveLength(0);
  } finally {
    await service?.close();
    await tracking?.close();
    await f.close();
  }
});
test("manual disable and retrack fence an already running observation", async () => {
  const f = await fixture();
  let tracking: TrackingService | undefined;
  try {
    const pr = f.store.tracking.track(url, owner);
    let resolve: ((value: ObservationInput) => void) | undefined;
    let calls = 0;
    tracking = new TrackingService(f.store.tracking, f.config, () => f.now, {
      read: () => {
        calls++;

        return calls === 1
          ? new Promise<ObservationInput>((done) => {
              resolve = done;
            })
          : Promise.resolve({ ...observation(f.now), headSha: "new-head" });
      },
    });
    const first = tracking.refresh(pr.id);
    f.store.tracking.untrack(pr.id);
    f.store.tracking.track(url, owner);
    const second = tracking.refresh(pr.id);
    if (resolve === undefined) {
      throw new Error("Read did not begin");
    }

    resolve(observation(f.now, "closed"));
    await Promise.all([first, second]);
    expect(calls).toBe(2);
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Watching);
    expect(f.store.tracking.pr(pr.id).observation?.headSha).toBe("new-head");
  } finally {
    await tracking?.close();
    await f.close();
  }
});

test("notification access failures retain server retry deadlines", () => {
  const response =
    "HTTP/2 403 Forbidden\r\nDate: Thu, 12 Nov 2026 00:00:00 GMT\r\nRetry-After: 120\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 1794441900\r\n\r\n{}";
  expect(notificationAccessError(response).retryAt).toBe(
    Math.max(Date.parse("2026-11-12T00:02:00Z"), 1794441901000),
  );
  expect(notificationAccessError("HTTP/2 401 Unauthorized\r\n\r\n{}").retryAt).toBeUndefined();
});

test("retirement deadlines expire locally during a shared GitHub cooldown without resuming archived polling", async () => {
  const f = await fixture();
  let reads = 0;
  const retryAt = f.now + 2 * 86400000;
  const service = new TrackingService(f.store.tracking, f.config, () => f.now, {
    read: () => {
      reads++;

      return reads === 1
        ? Promise.reject(new GitHubRateLimitError(retryAt))
        : Promise.resolve(observation(f.now, "closed"));
    },
  });
  try {
    const pr = f.store.tracking.track(url, owner);
    f.store.tracking.observe(pr.id, observation(f.now, "open", "in_progress"), f.config);
    f.store.tracking.observe(pr.id, observation(f.now, "closed", "in_progress"), f.config);
    await service.refresh(pr.id);
    expect(reads).toBe(1);
    f.advance(86400001);
    service.tick();
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Archived);
    expect(f.store.tracking.checks.list(pr.id)[0]?.state).toBe(CheckWatchState.Expired);
    await rejects(service.refresh(pr.id), GitHubRateLimitError);
    expect(reads).toBe(1);
    f.advance(86400000);
    service.tick();
    expect(reads).toBe(1);
    await service.refresh(pr.id);
    expect(reads).toBe(2);
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Archived);
  } finally {
    await service.close();
    await f.close();
  }
});
test("startup archives cached settled merged PRs without fetching or removing history", async () => {
  const f = await fixture();
  try {
    const pr = f.store.tracking.track(url, owner);
    f.store.tracking.observe(pr.id, observation(f.now), f.config);
    f.store.tracking.observe(pr.id, { ...observation(f.now), lifecycle: "merged" }, f.config);
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Draining);
    f.reopen();
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Archived);
    expect(f.store.tracking.prs().length).toBe(1);
    expect(f.store.tracking.actions().length).toBeGreaterThan(0);
    f.reopen();
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Archived);
  } finally {
    await f.close();
  }
});
test("startup retains draining PRs whose cached checks are still running", async () => {
  const f = await fixture();
  try {
    const pr = f.store.tracking.track(url, owner);
    f.store.tracking.observe(
      pr.id,
      { ...observation(f.now, "open", "in_progress"), lifecycle: "merged" },
      f.config,
    );
    f.reopen();
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Draining);
  } finally {
    await f.close();
  }
});

test("SDK notification cooldown survives coordinator restart", async () => {
  const f = await fixture();
  let tracking: TrackingService | undefined;
  let service: NotificationService | undefined;
  let calls = 0;
  const reader = () =>
    githubNotificationReader(
      new GitHubReads(
        (request) => {
          calls++;

          return Promise.resolve(
            request.path === "user"
              ? {
                  status: 200,
                  headers: new Map<string, string>(),
                  body: '{"login":"owner"}',
                }
              : {
                  status: 429,
                  headers: new Map([["retry-after", "180"]]),
                  body: '{"message":"rate limit"}',
                },
          );
        },
        () => f.now,
      ),
    );
  try {
    const pr = f.store.tracking.track(url, owner);
    f.store.tracking.observe(pr.id, observation(f.now, "closed"), f.config);
    f.store.tracking.observe(pr.id, observation(f.now, "closed"), f.config);
    tracking = new TrackingService(f.store.tracking, f.config, () => f.now);
    service = new NotificationService(f.store.notifications, tracking, () => f.now, reader());
    await service.flush();
    expect(f.store.notifications.status().nextPollAt).toBe(f.now + 180000);
    await service.close();
    await tracking.close();
    f.reopen();
    f.advance(61000);
    tracking = new TrackingService(f.store.tracking, f.config, () => f.now);
    service = new NotificationService(f.store.notifications, tracking, () => f.now, reader());
    await service.flush();
    expect(calls).toBe(2);
  } finally {
    await service?.close();
    await tracking?.close();
    await f.close();
  }
});

test("queued manual refresh can revisit archived enrollment without restarting automatic polls", async () => {
  const f = await fixture();
  let reads = 0;
  const service = new TrackingService(f.store.tracking, f.config, () => f.now, {
    schedules: f.store.schedules,
    read: () => {
      reads++;
      return Promise.resolve(observation(f.now, "closed", "completed"));
    },
  });
  try {
    const pr = f.store.tracking.track(url, owner);
    f.store.tracking.observe(pr.id, observation(f.now, "closed", "completed"), f.config);
    f.store.tracking.observe(pr.id, observation(f.now, "closed", "completed"), f.config);
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Archived);
    service.tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(reads).toBe(0);
    service.requestRefresh(pr.id);
    service.tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(reads).toBe(1);
    const entry = f.store.schedules.get(`tracking:${pr.id}`);
    expect(entry?.lastAttemptAtMs).toBe(f.now);
    f.advance(900000);
    service.tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(reads).toBe(1);
    f.store.tracking.untrack(pr.id);
    expect(() => {
      service.requestRefresh(pr.id);
    }).toThrow();
  } finally {
    await service.close();
    await f.close();
  }
});

for (const terminal of ["closed", "merged"] as const) {
  test(`${terminal} pending review drains through restart; submitted feedback survives archive without replaying pre-closure actions`, async () => {
    const f = await fixture();
    try {
      const pr = f.store.tracking.track(url, owner);
      const feedback = (id: string) =>
        feedbackRevision({
          source: "inline",
          id,
          author: "owner",
          body: "Extract the install finder into a variable",
          url: `${url}#discussion_r${id}`,
          headSha: "a".repeat(40),
          reviewId: "review",
        });
      const before = feedback("1"),
        after = feedback("2");
      f.store.tracking.observe(
        pr.id,
        {
          ...observation(f.now),
          feedback: { state: "complete", value: [before] },
        },
        f.config,
      );
      const prior = f.store.tracking
        .actions()
        .find((action) => action.blocker.kind === "review_feedback");
      if (prior === undefined) {
        throw new Error("Missing original review action");
      }

      const pending: ObservationInput = {
        ...observation(f.now),
        lifecycle: terminal,
        reviews: {
          state: "complete",
          value: [
            {
              id: "review",
              author: "owner",
              headSha: "a".repeat(40),
              state: "PENDING",
              at: 0,
              url,
            },
          ],
        },
        feedback: { state: "complete", value: [before] },
      };
      f.store.tracking.observe(pr.id, pending, f.config);
      const deadline = f.store.tracking.pr(pr.id).drainDeadlineAt;
      f.store.tracking.observe(pr.id, pending, f.config);
      expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Draining);
      expect(f.store.tracking.action(prior.id).progress.state).toBe(ActionState.Superseded);
      f.reopen();
      expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Draining);
      expect(f.store.tracking.pr(pr.id).drainDeadlineAt).toBe(deadline);
      f.advance(1000);
      const submitted: ObservationInput = {
        ...pending,
        observedAt: f.now,
        reviews: {
          state: "complete",
          value: [
            {
              id: "review",
              author: "owner",
              headSha: "a".repeat(40),
              state: "COMMENTED",
              at: f.now,
              url,
            },
          ],
        },
        feedback: { state: "complete", value: [before, after] },
      };
      f.store.tracking.observe(pr.id, submitted, f.config);
      expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Archived);
      const late = f.store.tracking
        .actions()
        .find(
          (action) =>
            action.blocker.kind === "review_feedback" && action.blocker.feedback.id === "2",
        );
      if (late === undefined) {
        throw new Error("Missing late review action");
      }

      const delivery = f.store.tracking.deliveries().find((item) => item.actionId === late.id);
      if (delivery === undefined) {
        throw new Error("Missing late review delivery");
      }

      f.store.tracking.inbox.record(delivery.id, "Late submitted review");
      f.store.tracking.observe(pr.id, submitted, f.config);
      f.reopen();
      expect(f.store.tracking.action(late.id).progress.state).toBe(ActionState.Open);
      expect(f.store.tracking.inbox.get(delivery.id)?.applicable).toBe(true);
      expect(
        f.store.tracking.actions().filter((action) => action.blocker.kind === "review_feedback"),
      ).toHaveLength(2);
      expect(
        f.store.tracking.deliveries().filter((item) => item.actionId === late.id),
      ).toHaveLength(1);
    } finally {
      await f.close();
    }
  });
}

test("a pending review cannot extend the original drain deadline", async () => {
  const f = await fixture();
  try {
    const pr = f.store.tracking.track(url, owner);
    const pending: ObservationInput = {
      ...observation(f.now),
      lifecycle: "merged",
      reviews: {
        state: "complete",
        value: [
          {
            id: "draft",
            author: "owner",
            headSha: "a".repeat(40),
            state: "PENDING",
            at: 0,
            url,
          },
        ],
      },
    };
    f.store.tracking.observe(pr.id, pending, f.config);
    const deadline = f.store.tracking.pr(pr.id).drainDeadlineAt;
    f.advance(86399999);
    f.store.tracking.observe(pr.id, { ...pending, observedAt: f.now }, f.config);
    f.reopen();
    expect(f.store.tracking.pr(pr.id).state).toBe(TrackingState.Draining);
    expect(f.store.tracking.pr(pr.id).drainDeadlineAt).toBe(deadline);
    f.advance(1);
    f.store.tracking.retirement.expire();
    expect(f.store.tracking.pr(pr.id).archiveReason).toBe(ArchiveReason.Deadline);
  } finally {
    await f.close();
  }
});
