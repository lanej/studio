import { EventSourceParserStream, ParseError } from "eventsource-parser/stream";
import { canonicalPR } from "../github/pr-identity.js";
import {
  githubReads,
  GitHubHTTPError,
  GitHubRateLimitError,
  type GitHubReads,
} from "../github/reads.js";

/** The first hint marks attachment; later hints mark events. Normal cancellation closes the stream and resolves. */
export type PullRequestEventListener = (
  url: string,
  onHint: () => void,
  signal: AbortSignal,
) => Promise<void>;

const eventTypes = [
  "com.github.pull_request.review.submitted.v1",
  "com.github.pull_request.state.changed.v1",
  "com.github.pull_request.head.changed.v1",
  "com.github.pull_request.merge_conflict.v1",
  "com.github.pull_request.check_suite.status.changed.v1",
];
const maximumEventSize = 65536;

export class GitHubEventsUnavailableError extends Error {
  constructor(
    message = "GitHub event streams are unavailable",
    readonly scope: "account" | "resource" = "account",
  ) {
    super(message);
    this.name = "GitHubEventsUnavailableError";
  }
}

class EventStreamError extends Error {}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function json(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function unavailable(error: GitHubHTTPError): GitHubEventsUnavailableError | undefined {
  if (error.status === 401) {
    return new GitHubEventsUnavailableError(
      "GitHub event streams require valid GitHub authentication",
    );
  }

  if (error.status === 403) {
    const body = json(error.responseBody ?? "");
    const preview =
      record(body) &&
      ((typeof body["message"] === "string" &&
        /event subscriptions are not enabled for this account/iu.test(body["message"])) ||
        (Array.isArray(body["errors"]) &&
          body["errors"].some(
            (entry: unknown) =>
              record(entry) &&
              entry["resource"] === "EventSubscription" &&
              entry["code"] === "not_enabled",
          )));

    return new GitHubEventsUnavailableError(
      preview
        ? "GitHub Event Streams preview is not enabled for this account"
        : "GitHub event stream access is forbidden for this pull request",
      preview ? "account" : "resource",
    );
  }

  if (error.status === 404) {
    return new GitHubEventsUnavailableError(
      "GitHub event stream resource is unavailable",
      "resource",
    );
  }

  return undefined;
}

async function openStream(
  client: Pick<GitHubReads, "post" | "stream">,
  resource: string,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
  for (let attempt = 0; attempt < 2; attempt++) {
    // POST reuses the same subscription until expiry, so reconnects need no local subscription registry.
    const subscription = await client.post(
      "event-subscriptions",
      { resource_url: resource, event_types: eventTypes },
      signal,
    );
    if (
      !record(subscription) ||
      typeof subscription["id"] !== "string" ||
      subscription["id"] === "" ||
      subscription["id"].length > 256
    ) {
      throw new EventStreamError("Invalid GitHub event subscription response");
    }

    try {
      // Keep credentials on the fixed GitHub API origin, regardless of URLs in provider payloads.
      return await client.stream(
        `event-subscriptions/${encodeURIComponent(subscription["id"])}/events`,
        signal,
      );
    } catch (error) {
      if (!(error instanceof GitHubHTTPError && error.status === 404 && attempt === 0)) {
        throw error;
      }
      // A reused subscription may expire between POST and GET; recreate once before giving up.
    }
  }
  throw new EventStreamError("GitHub event subscription could not be opened");
}

async function consumeEvents(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  onHint: () => void,
  signal: AbortSignal,
): Promise<void> {
  const decoder = new TextDecoderStream();
  const parser = new EventSourceParserStream({ maxBufferSize: maximumEventSize });
  // Keep the pipe promises so returning from a failed parser also joins upstream body cancellation.
  const piping = Promise.allSettled([
    body.pipeTo(decoder.writable, { signal }),
    decoder.readable.pipeTo(parser.writable, { signal }),
  ]);
  const reader = parser.readable.getReader();
  const hint = () => {
    if (signal.aborted) {
      return;
    }

    try {
      onHint();
    } catch {
      throw new EventStreamError("GitHub event refresh callback failed");
    }
  };
  let failure: Error | undefined;
  try {
    hint();
    while (!signal.aborted) {
      const next = await reader.read();
      if (next.done) {
        throw new EventStreamError("GitHub event stream disconnected");
      }

      const event = next.value;
      // The parser bounds retained fragments; a complete event in one chunk needs its own limit.
      if (Buffer.byteLength(event.data) > maximumEventSize) {
        throw new EventStreamError("GitHub event stream exceeded the event size limit");
      }

      const value = json(event.data);
      if (event.event === "github.stream.end") {
        if (record(value) && value["outcome"] === "subscription_ended") {
          throw new EventStreamError("GitHub event subscription ended");
        }

        if (record(value) && value["outcome"] === "reconnect") {
          throw new EventStreamError("GitHub event stream requested reconnection");
        }

        throw new EventStreamError("GitHub event stream ended with an unknown outcome");
      }

      if (
        record(value) &&
        value["specversion"] === "1.0" &&
        typeof value["id"] === "string" &&
        value["id"] !== "" &&
        typeof value["source"] === "string" &&
        value["source"] !== "" &&
        value["type"] === event.event &&
        eventTypes.includes(event.event ?? "")
      ) {
        hint();
      }
    }
  } catch (error) {
    failure =
      error instanceof Error
        ? error
        : new EventStreamError("GitHub event stream could not be read");
  } finally {
    try {
      await reader.cancel();
    } catch {
      // An already-errored reader rejects cancellation with its original read/abort failure.
      if (failure === undefined && !signal.aborted) {
        failure = new EventStreamError("GitHub event stream cleanup could not be confirmed");
      }
    } finally {
      reader.releaseLock();
      await piping;
    }
  }
  if (failure !== undefined) {
    throw failure;
  }
}

/**
 * Uses the shared Octokit client for authenticated subscriptions and streaming requests.
 * The SSE library owns framing; the coordinator owns retries and current-state refreshes.
 * Every attachment emits a hint because GitHub does not replay events missed while disconnected.
 */
export function createPullRequestEventListener(
  client: Pick<GitHubReads, "post" | "stream"> = githubReads,
): PullRequestEventListener {
  return async (url, onHint, signal) => {
    if (signal.aborted) {
      return;
    }

    const controller = new AbortController();
    const active = AbortSignal.any([signal, controller.signal]);
    try {
      const body = await openStream(client, canonicalPR(url), active);
      await consumeEvents(body, onHint, active);
    } catch (error) {
      if (active.aborted) {
        return;
      }

      if (error instanceof GitHubHTTPError) {
        throw unavailable(error) ?? error;
      }

      if (error instanceof GitHubRateLimitError || error instanceof EventStreamError) {
        throw error;
      }

      if (error instanceof ParseError) {
        throw new Error("GitHub event stream exceeded the parser buffer limit", { cause: error });
      }

      throw new Error(
        "GitHub event stream could not be read; check authentication, access and connectivity",
        { cause: error },
      );
    } finally {
      controller.abort();
    }
  };
}

export const listenForPullRequestEvents: PullRequestEventListener =
  createPullRequestEventListener();
