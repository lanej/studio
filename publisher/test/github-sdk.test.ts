import { GitHubRequestCancelledError } from "../src/github/errors.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sdkTransport, sdkTransports } from "../src/github/sdk.js";
import { GitHubReads, GitHubHTTPError, GitHubRateLimitError } from "../src/github/reads.js";
import { Store } from "../src/coordinator/store.js";
import { GitHubScheduler } from "../src/scheduling/service.js";
import { defaultSchedulerPolicy } from "../src/scheduling/contracts.js";

test("official SDK caches credentials and preserves conditional responses and typed payloads", async () => {
  let tokens = 0;
  const calls: Request[] = [];
  const transport = sdkTransport(
    () => {
      tokens++;
      return Promise.resolve("fixture-secret");
    },
    (input, init) => {
      const request = new Request(input, init);
      calls.push(request);
      if (calls.length === 1) {
        return Promise.resolve(
          new Response('{"head":"one"}', {
            headers: { etag: '"one"', "content-type": "application/json" },
          }),
        );
      }

      if (calls.length === 2) {
        return Promise.resolve(new Response(null, { status: 304 }));
      }

      return Promise.resolve(
        new Response('{"uuid":"accepted"}', {
          headers: { "content-type": "application/json" },
        }),
      );
    },
  );
  const reads = new GitHubReads(transport);
  assert.deepEqual(await reads.read("repos/o/r/pulls/1"), { head: "one" });
  assert.deepEqual(await reads.read("repos/o/r/pulls/1"), { head: "one" });
  await reads.write("repos/o/r/pulls/1/merge-async", {
    bypass_rules: false,
    sha: "head",
  });
  assert.equal(tokens, 1);
  assert.equal(calls[0]?.url, "https://api.github.com/repos/o/r/pulls/1");
  assert.equal(calls[0].headers.get("authorization"), "token fixture-secret");
  assert.equal(calls[1]?.headers.get("if-none-match"), '"one"');
  const write = calls[2];
  assert(write !== undefined);
  const payload: unknown = JSON.parse(await write.text());
  assert.deepEqual(payload, { bypass_rules: false, sha: "head" });
});
test("SDK HTTP errors retain quota headers without hidden retries", async () => {
  let calls = 0;
  const reads = new GitHubReads(
    sdkTransport(
      () => Promise.resolve("fixture-secret"),
      () => {
        calls++;

        return Promise.resolve(
          new Response('{"message":"Secondary rate limit"}', {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "90",
            },
          }),
        );
      },
    ),
    () => 1000,
  );
  await assert.rejects(
    reads.read("user"),
    (e) => e instanceof GitHubRateLimitError && e.retryAtMs === 91000,
  );
  await assert.rejects(reads.query("query { viewer { login } }"), GitHubRateLimitError);
  assert.equal(calls, 1);
});
test("dispatch authority is rechecked after credential acquisition, and secrets stay out of network errors", async () => {
  let release: ((token: string) => void) | undefined;
  let calls = 0;
  let allowed = true;
  const transport = sdkTransport(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    () => {
      calls++;
      return Promise.reject(new Error("fixture-secret"));
    },
  );
  const work = transport(
    { method: "PUT", path: "repos/o/r/pulls/1/merge-async" },
    undefined,
    () => {
      if (!allowed) {
        throw new Error("Authority withdrawn");
      }
    },
  );
  allowed = false;
  assert(release !== undefined);
  release("fixture-secret");
  await assert.rejects(work, /Authority withdrawn/);
  assert.equal(calls, 0);
  await assert.rejects(
    transport({ method: "GET", path: "user" }),
    (e) => e instanceof Error && !e.message.includes("fixture-secret"),
  );
  await assert.rejects(transport({ method: "GET", path: "https://example.invalid/" }), /relative/);
});

test("SDK responses stop at the streaming size limit", async () => {
  let cancelled = false;
  let chunks = 0;
  const transport = sdkTransport(
    () => Promise.resolve("fixture-secret"),
    () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              chunks++;
              controller.enqueue(new Uint8Array(1024 * 1024));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
      ),
  );
  await assert.rejects(transport({ method: "GET", path: "large" }));
  assert.equal(cancelled, true);
  assert(chunks <= 4);
});

test("SDK cancellations are typed without exposing the failed request or credentials", async () => {
  const controller = new AbortController();
  const transport = sdkTransport(
    () => Promise.resolve("fixture-secret"),
    () => {
      controller.abort();
      return Promise.reject(new Error("fixture-secret"));
    },
  );
  await assert.rejects(transport({ method: "GET", path: "user" }, controller.signal), (error) => {
    assert(error instanceof GitHubRequestCancelledError);
    assert.equal(error.message, "GitHub request cancelled");
    assert.equal(error.cause, undefined);
    assert(!JSON.stringify(error).includes("fixture-secret"));
    return true;
  });
  await assert.rejects(
    transport({ method: "GET", path: "user" }, controller.signal),
    GitHubRequestCancelledError,
  );
});

test("SDK subscriptions share authentication and return event bytes while the response remains open", async () => {
  let tokens = 0;
  const calls: Request[] = [];
  let source: ReadableStreamDefaultController<Uint8Array> | undefined;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller;
      controller.enqueue(new TextEncoder().encode("data: first\n\n"));
    },
    cancel() {
      cancelled = true;
    },
  });
  const reads = new GitHubReads(
    sdkTransports(
      () => {
        tokens++;
        return Promise.resolve("fixture-secret");
      },
      (input, init) => {
        const request = new Request(input, init);
        calls.push(request);
        if (request.url.endsWith("/events")) {
          return Promise.resolve(
            new Response(body, {
              headers: {
                "content-type": "text/event-stream; charset=utf-8",
                "x-ratelimit-limit": "5000",
                "x-ratelimit-remaining": "4998",
                "x-ratelimit-reset": "3600",
              },
            }),
          );
        }

        return Promise.resolve(
          new Response(request.method === "POST" ? '{"id":"subscription"}' : '{"login":"octo"}', {
            headers: { "content-type": "application/json" },
          }),
        );
      },
    ),
    () => 1000,
  );
  const controller = new AbortController();
  const fields = {
    resource_url: "https://github.com/owner/repo/pull/1",
    event_types: ["com.github.pull_request.review.submitted.v1"],
  };
  await reads.post("event-subscriptions", fields, controller.signal);
  const stream = await reads.stream("event-subscriptions/subscription/events", controller.signal);
  const reader = stream.getReader();
  try {
    assert.equal(new TextDecoder().decode((await reader.read()).value), "data: first\n\n");
    assert.deepEqual(await reads.read("user"), { login: "octo" });
    assert(source !== undefined);
    source.enqueue(new TextEncoder().encode("data: second\n\n"));
    assert.equal(new TextDecoder().decode((await reader.read()).value), "data: second\n\n");
    assert.equal(tokens, 1);
    assert.equal(reads.usage().requests, 3);
    assert.equal(reads.usage().rest?.remaining, 4998);
    const subscription = calls[0];
    assert(subscription !== undefined);
    assert.deepEqual(JSON.parse(await subscription.text()) as unknown, fields);
    const streamRequest = calls[1];
    assert(streamRequest !== undefined);
    assert.equal(streamRequest.headers.get("authorization"), "token fixture-secret");
    assert.equal(streamRequest.headers.get("accept"), "text/event-stream");
    assert.equal(streamRequest.redirect, "error");
    assert.equal(streamRequest.signal.aborted, false);
    controller.abort();
    assert.equal(streamRequest.signal.aborted, true);
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  assert.equal(cancelled, true);
});

test("event stream handshakes share request pacing without occupying dispatch for their lifetime", async () => {
  const directory = await mkdtemp(join(tmpdir(), "octo-sdk-stream-"));
  let now = 0;
  const starts: number[] = [];
  const store = new Store(directory, () => now);
  const scheduler = new GitHubScheduler(
    store.schedules,
    defaultSchedulerPolicy,
    () => now,
    () => Promise.reject(new Error("Unexpected review load")),
    () => {},
  );
  const body = new ReadableStream<Uint8Array>();
  const reads = new GitHubReads(
    sdkTransports(
      () => Promise.resolve("fixture-secret"),
      () => {
        starts.push(now);

        return Promise.resolve(
          starts.length === 1
            ? new Response(body, { headers: { "content-type": "text/event-stream" } })
            : new Response('{"login":"octo"}', { headers: { "content-type": "application/json" } }),
        );
      },
    ),
    () => now,
  );
  reads.setDispatcher(scheduler);
  const controller = new AbortController();
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    const opening = reads.stream("event-subscriptions/fixture/events", controller.signal);
    const following = reads.read("user");
    scheduler.tick();
    await settle();
    await opening;
    now = 1999;
    scheduler.tick();
    await settle();
    assert.deepEqual(starts, [0]);
    now = 2000;
    scheduler.tick();
    assert.deepEqual(await following, { login: "octo" });
    assert.deepEqual(starts, [0, 2000]);
    assert.equal(reads.usage().requests, 2);
  } finally {
    controller.abort();
    await body.cancel();
    await scheduler.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const status of [403, 429, 503]) {
  test(`SDK event-stream HTTP ${String(status)} retains bounded evidence and shared cooldowns`, async () => {
    let requests = 0;
    const body = JSON.stringify({
      message: status === 403 ? "Preview access required" : "Retry later",
      errors: [{ resource: "EventSubscription", code: "not_enabled" }],
    });
    const reads = new GitHubReads(
      sdkTransports(
        () => Promise.resolve("fixture-secret"),
        () => {
          requests++;

          return Promise.resolve(
            new Response(body, {
              status,
              headers: { "content-type": "application/json", "retry-after": "90" },
            }),
          );
        },
      ),
      () => 1000,
    );
    await assert.rejects(
      reads.stream("event-subscriptions/fixture/events", new AbortController().signal),
      (error) => {
        if (status === 429) {
          assert(error instanceof GitHubRateLimitError);
          assert.equal(error.retryAtMs, 91000);
        } else {
          assert(error instanceof GitHubHTTPError);
          assert.equal(error.status, status);
          assert.equal(error.responseBody, body);
          assert.equal(error.retryAtMs, status === 503 ? 91000 : undefined);
          assert(!error.message.includes("Preview access required"));
        }

        return true;
      },
    );
    if (status !== 403) {
      await assert.rejects(reads.read("user"), GitHubRateLimitError);
      assert.equal(requests, 1);
    }
  });
}

test("streaming only bypasses body bounds for successful event streams and rejects foreign URLs", async () => {
  let cancelled = false;
  let requests = 0;
  const transports = sdkTransports(
    () => Promise.resolve("fixture-secret"),
    () => {
      requests++;

      return Promise.resolve(
        requests === 1
          ? new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  controller.enqueue(new Uint8Array(1024 * 1024));
                },
                cancel() {
                  cancelled = true;
                },
              }),
              { status: 403, headers: { "content-type": "text/event-stream" } },
            )
          : new Response("{}", { headers: { "content-type": "application/json" } }),
      );
    },
  );
  await assert.rejects(transports.stream("https://example.invalid/events"), /API-relative/);
  await assert.rejects(transports.stream("//example.invalid/events"), /API-relative/);
  assert.equal(requests, 0);
  await assert.rejects(
    transports.stream("event-subscriptions/fixture/events"),
    /GitHub unavailable/,
  );
  assert.equal(cancelled, true);
  await assert.rejects(
    transports.stream("event-subscriptions/fixture/events"),
    /GitHub unavailable/,
  );
});

for (const phase of ["authentication", "headers"] as const) {
  test(`event stream cancellation during ${phase} releases the request without exposing credentials`, async () => {
    const authentication = Promise.withResolvers<string>();
    const headers = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<undefined>();
    const controller = new AbortController();
    let requests = 0;
    const transports = sdkTransports(
      () =>
        phase === "authentication" ? authentication.promise : Promise.resolve("fixture-secret"),
      (_input, init) => {
        requests++;
        started.resolve(undefined);
        const cancel = () => {
          headers.reject(new Error("fixture-secret"));
        };
        if (init?.signal?.aborted === true) {
          cancel();
        } else {
          init?.signal?.addEventListener("abort", cancel, { once: true });
        }

        return headers.promise;
      },
    );
    const opening = transports.stream("event-subscriptions/fixture/events", controller.signal);
    if (phase === "headers") {
      await started.promise;
    }

    controller.abort();
    authentication.resolve("fixture-secret");
    await assert.rejects(opening, (error) => {
      assert(error instanceof GitHubRequestCancelledError);
      assert(!JSON.stringify(error).includes("fixture-secret"));
      return true;
    });
    assert.equal(requests, phase === "authentication" ? 0 : 1);
  });
}
