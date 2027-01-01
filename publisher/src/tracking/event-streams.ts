import type { ScheduledTask, WorkScheduler } from "../scheduling/work.js";
import { GitHubHTTPError } from "../github/reads.js";
import {
  GitHubEventsUnavailableError,
  listenForPullRequestEvents,
  type PullRequestEventListener,
} from "./github-events.js";
import { TrackingState } from "./retirement.js";
import type { TrackingService } from "./service.js";

interface Listener {
  controller: AbortController;
  work: Promise<void>;
}

interface Retry {
  at: number;
  delay: number;
}

export interface EventStreamOptions {
  listen?: PullRequestEventListener;
  notBefore?: () => number;
  report?: (kind: "connected" | "retry" | "unavailable", detail: string) => void;
}

// Bound open connections; potentially shared subscriptions outlive their listeners.
const maximumListeners = 20;
const minimumRetryMs = 30000;
const maximumRetryMs = 900000;

/** Optional change hints; current-state reads and workflow authority remain with tracking. */
export class EventStreamService {
  private task: ScheduledTask | undefined;
  private readonly listeners = new Map<string, Listener>();
  private readonly retries = new Map<string, Retry>();
  private readonly failures = new Map<string, string>();
  private readonly unavailableResources = new Set<string>();
  private readonly cleanupFailures: unknown[] = [];
  private nextStartAt = 0;
  private stopped = false;
  private unavailable = false;

  constructor(
    private readonly tracking: TrackingService,
    private readonly now: () => number = Date.now,
    private readonly options: EventStreamOptions = {},
  ) {}

  start(scheduler: WorkScheduler): void {
    if (this.tracking.config.eventStreams !== true || this.stopped) {
      return;
    }

    this.task = scheduler.task("github-event-streams", () => this.tick());
    this.task.wake();
  }

  wake(): void {
    this.task?.wake();
  }

  private eligible(id: string): boolean {
    const pr = this.tracking.store.prContext(id);

    return (
      pr.enabled && (pr.state === TrackingState.Watching || pr.state === TrackingState.Draining)
    );
  }

  tick(): number | undefined {
    if (this.stopped || this.unavailable || this.tracking.config.eventStreams !== true) {
      return;
    }

    const active = this.tracking.store
      .prContexts()
      .filter(
        (pr) =>
          pr.enabled &&
          (pr.state === TrackingState.Watching || pr.state === TrackingState.Draining),
      );
    const activeIds = new Set(active.map((pr) => pr.id));
    for (const id of this.unavailableResources) {
      if (!activeIds.has(id)) {
        this.unavailableResources.delete(id);
      }
    }
    const selected = active
      .filter((pr) => !this.unavailableResources.has(pr.id))
      .slice(0, maximumListeners);
    const ids = new Set(selected.map((pr) => pr.id));
    for (const [id, listener] of this.listeners) {
      if (!ids.has(id)) {
        listener.controller.abort();
      }
    }
    for (const id of this.retries.keys()) {
      if (!ids.has(id)) {
        this.retries.delete(id);
      }
    }
    for (const id of this.failures.keys()) {
      if (!ids.has(id)) {
        this.failures.delete(id);
      }
    }

    const now = this.now();
    let next = Infinity;
    for (const pr of selected) {
      if (this.listeners.has(pr.id) || this.listeners.size >= maximumListeners) {
        continue;
      }

      const at = Math.max(
        this.nextStartAt,
        this.retries.get(pr.id)?.at ?? 0,
        this.options.notBefore?.() ?? 0,
      );
      if (at > now) {
        next = Math.min(next, at);
        continue;
      }

      this.attach(pr.id, pr.url);
      this.nextStartAt = now + (this.tracking.config.polling?.requestSpacingMs ?? 2000);
    }
    return Number.isFinite(next) ? next : undefined;
  }

  private attach(id: string, url: string): void {
    const controller = new AbortController();
    const listener: Listener = { controller, work: Promise.resolve() };
    this.listeners.set(id, listener);
    let attached = false;
    const hint = () => {
      if (
        this.stopped ||
        controller.signal.aborted ||
        this.listeners.get(id) !== listener ||
        !this.eligible(id)
      ) {
        return;
      }

      // The first hint is attachment; only a subsequent event proves recovery from repeated disconnects.
      if (attached) {
        if (this.failures.delete(id)) {
          this.options.report?.("connected", `${url}: event stream recovered`);
        }

        this.retries.delete(id);
      }

      attached = true;
      // Attach/reconnect hints close the no-replay gap; event payloads never become PR evidence.
      this.tracking.requestRefresh(id);
    };
    listener.work = Promise.resolve()
      .then(() => (this.options.listen ?? listenForPullRequestEvents)(url, hint, controller.signal))
      .then(() => {
        if (!controller.signal.aborted) {
          throw new Error("GitHub event stream ended; polling remains active");
        }
      })
      .catch((error: unknown) => {
        // Normal cancellation resolves after the stream is closed.
        if (this.stopped || controller.signal.aborted) {
          this.cleanupFailures.push(error);
          this.unavailable = true;
          for (const current of this.listeners.values()) {
            current.controller.abort();
          }
          if (!this.stopped) {
            this.options.report?.(
              "unavailable",
              "Event listener cleanup could not be confirmed; polling remains active",
            );
          }

          return;
        }

        const reason = error instanceof Error ? error.message : "GitHub event stream failed";
        if (error instanceof GitHubEventsUnavailableError) {
          if (error.scope === "account") {
            this.unavailable = true;
            for (const current of this.listeners.values()) {
              current.controller.abort();
            }
          } else {
            this.unavailableResources.add(id);
          }

          this.options.report?.(
            "unavailable",
            `${url}: ${reason}; polling remains active. Restart Publisher after resolving access.`,
          );
          return;
        }

        const delay = Math.min(
          maximumRetryMs,
          (this.retries.get(id)?.delay ?? minimumRetryMs / 2) * 2,
        );
        this.retries.set(id, {
          at: Math.max(
            this.now() + delay,
            error instanceof GitHubHTTPError ? (error.retryAtMs ?? 0) : 0,
          ),
          delay,
        });
        if (this.failures.get(id) !== reason) {
          this.failures.set(id, reason);
          this.options.report?.(
            "retry",
            `${url}: ${reason}; retry scheduled, polling remains active`,
          );
        }
      })
      .finally(() => {
        if (this.listeners.get(id) === listener) {
          this.listeners.delete(id);
        }

        this.wake();
      });
  }

  stop(): void {
    this.stopped = true;
    this.task?.close();
    for (const listener of this.listeners.values()) {
      listener.controller.abort();
    }
  }

  async close(): Promise<void> {
    this.stop();
    await Promise.all([...this.listeners.values()].map((listener) => listener.work));
    if (this.cleanupFailures.length > 0) {
      throw new AggregateError(
        this.cleanupFailures,
        "Event listener cleanup could not be confirmed",
      );
    }
  }
}
