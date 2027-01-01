import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  createPullRequestEventListener,
  GitHubEventsUnavailableError,
} from "../src/tracking/github-events.js";
import { GitHubReads, GitHubHTTPError, GitHubRateLimitError } from "../src/github/reads.js";
import { sdkTransports } from "../src/github/sdk.js";

const url = "https://github.com/Owner/Repo/pull/42";
const review = "com.github.pull_request.review.submitted.v1";
const head = "com.github.pull_request.head.changed.v1";
const cloudEvent = (type: string, id: string) =>
  JSON.stringify({
    specversion: "1.0",
    id,
    source: "café",
    type,
    data: { api_url: "https://untrusted.invalid/" },
  });
const response = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function fixture(reply: (request: Request) => Response | Promise<Response>) {
  const calls: Request[] = [];
  const reads = new GitHubReads(
    sdkTransports(
      () => Promise.resolve("fixture-secret"),
      (input, init) => {
        const request = new Request(input, init);
        calls.push(request);
        return Promise.resolve(reply(request));
      },
    ),
  );
  return { calls, listen: createPullRequestEventListener(reads) };
}

function eventBody(text: string, chunkSize = 17, end = false) {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset < bytes.length) {
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
        offset += chunkSize;
      } else if (end) {
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });

  return {
    response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
    cancelled: () => cancelled,
  };
}

test("Octokit and the SSE parser deliver attachment and named event hints across wire chunks", async () => {
  const body = eventBody(
    ": heartbeat\r\n\r\n" +
      `event: ${review}\r\ndata: ${cloudEvent(review, "one")}\r\n\r\n` +
      `event: ${review}\ndata: invalid-json\n\n` +
      `event: ignored\ndata: ${cloudEvent(review, "wrong-name")}\n\n` +
      `event: ${head}\ndata: ${cloudEvent(head, "two")}\n\n`,
    7,
  );
  const source = fixture((request) =>
    request.method === "POST"
      ? response({ id: "subscription-one", events_url: "https://untrusted.invalid/events" }, 201)
      : body.response,
  );
  const controller = new AbortController();
  let hints = 0;
  await source.listen(
    url,
    () => {
      hints++;
      if (hints === 3) {
        controller.abort();
      }
    },
    AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
  );
  assert.equal(hints, 3, "attachment and the two valid subscribed events must each refresh");
  assert.equal(body.cancelled(), true, "cancellation must close the response body");
  assert.equal(source.calls.length, 2, "event and response URLs must not trigger extra requests");
  assert.equal(source.calls[0]?.url, "https://api.github.com/event-subscriptions");
  assert.equal(
    source.calls[1]?.url,
    "https://api.github.com/event-subscriptions/subscription-one/events",
  );
  const post = source.calls[0];
  const payload: unknown = JSON.parse(await post.text());
  assert.deepEqual(payload, {
    resource_url: "https://github.com/owner/repo/pull/42",
    event_types: [
      review,
      "com.github.pull_request.state.changed.v1",
      head,
      "com.github.pull_request.merge_conflict.v1",
      "com.github.pull_request.check_suite.status.changed.v1",
    ],
  });
});

test("cancellation before dispatch and callback failure close the SDK listener without leaking diagnostics", async () => {
  const body = eventBody("");
  const source = fixture((request) =>
    request.method === "POST" ? response({ id: "one" }) : body.response,
  );
  await source.listen(
    url,
    () => assert.fail("cancelled listener emitted a hint"),
    AbortSignal.abort(),
  );
  assert.equal(source.calls.length, 0);
  await assert.rejects(
    source.listen(
      url,
      () => {
        throw new Error("fixture-secret");
      },
      AbortSignal.timeout(3000),
    ),
    { message: "GitHub event refresh callback failed" },
  );
  assert.equal(body.cancelled(), true);
});

test("stream endings close the response and return retryable outcomes to the coordinator", async () => {
  for (const [data, expected] of [
    ['{"outcome":"reconnect","reason":"new-server-reason"}', /requested reconnection/u],
    ['{"outcome":"subscription_ended","reason":"expired"}', /subscription ended/u],
    ['{"outcome":"unknown","reason":"fixture-secret"}', /unknown outcome/u],
  ] as const) {
    const body = eventBody(`event: github.stream.end\ndata: ${data}\n\n`);
    const source = fixture((request) =>
      request.method === "POST" ? response({ id: "one" }) : body.response,
    );
    let hints = 0;
    await assert.rejects(
      source.listen(
        url,
        () => {
          hints++;
        },
        AbortSignal.timeout(3000),
      ),
      expected,
    );
    assert.equal(hints, 1, "terminal events do not masquerade as PR changes");
    assert.equal(body.cancelled(), true);
    assert.equal(
      source.calls.length,
      2,
      "the transport must leave reconnect timing to the coordinator",
    );
  }
  const ended = eventBody(": final heartbeat\n\n", 17, true);
  const source = fixture((request) =>
    request.method === "POST" ? response({ id: "one" }) : ended.response,
  );
  await assert.rejects(
    source.listen(url, () => {}, AbortSignal.timeout(3000)),
    /disconnected/u,
  );
});

test("an expired subscription is recreated once and a missing PR does not loop", async () => {
  for (const available of [true, false]) {
    let subscriptions = 0;
    let streams = 0;
    const body = eventBody("");
    const source = fixture((request) => {
      if (request.method === "POST") {
        return response({ id: `subscription-${String(++subscriptions)}` });
      }

      streams++;
      return streams === 1 || !available ? response({ message: "Not Found" }, 404) : body.response;
    });
    const controller = new AbortController();
    const work = source.listen(
      url,
      () => {
        controller.abort();
      },
      AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
    );
    if (available) {
      await work;
      assert.equal(body.cancelled(), true);
    } else {
      await assert.rejects(
        work,
        (error: unknown) =>
          error instanceof GitHubEventsUnavailableError && error.scope === "resource",
      );
    }

    assert.equal(subscriptions, 2);
    assert.equal(streams, 2);
    assert.equal(
      source.calls[3]?.url,
      "https://api.github.com/event-subscriptions/subscription-2/events",
    );
  }
});

test("preview and authentication failures are distinct from resource access and subscription limits", async () => {
  const examples = [
    { status: 401, value: { message: "fixture-secret" }, scope: "account" },
    {
      status: 403,
      value: { errors: [{ resource: "EventSubscription", code: "not_enabled" }] },
      scope: "account",
    },
    { status: 403, value: { message: "Forbidden" }, scope: "resource" },
    { status: 404, value: { message: "Not Found" }, scope: "resource" },
  ];
  for (const example of examples) {
    const source = fixture(() => response(example.value, example.status));
    await assert.rejects(
      source.listen(
        url,
        () => assert.fail("HTTP rejection emitted a hint"),
        AbortSignal.timeout(3000),
      ),
      (error: unknown) => {
        assert(error instanceof GitHubEventsUnavailableError);
        assert.equal(error.scope, example.scope);
        assert.doesNotMatch(error.message, /fixture-secret/u);
        return true;
      },
    );
    assert.equal(source.calls.length, 1);
  }
  const limited = fixture(() => response({ message: "Subscription limit exceeded" }, 422));
  await assert.rejects(
    limited.listen(url, () => {}, AbortSignal.timeout(3000)),
    (error: unknown) => error instanceof GitHubHTTPError && error.status === 422,
  );
  const rateLimited = fixture(() =>
    response({ message: "rate limit" }, 429, { "retry-after": "60" }),
  );
  await assert.rejects(
    rateLimited.listen(url, () => {}, AbortSignal.timeout(3000)),
    GitHubRateLimitError,
  );
});

test("the SSE library and event limit reject oversized partial and complete frames", async () => {
  for (const [text, chunkSize, expected] of [
    ["data: " + "x".repeat(70000), 10000, /parser buffer limit/u],
    [`event: ${review}\ndata: ${"x".repeat(70000)}\n\n`, 100000, /event size limit/u],
  ] as const) {
    const body = eventBody(text, chunkSize);
    const source = fixture((request) =>
      request.method === "POST" ? response({ id: "one" }) : body.response,
    );
    let hints = 0;
    await assert.rejects(
      source.listen(
        url,
        () => {
          hints++;
        },
        AbortSignal.timeout(3000),
      ),
      expected,
    );
    assert.equal(hints, 1);
    assert.equal(body.cancelled(), true);
  }
});
