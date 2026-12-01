import { Input, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { processFailure, processMatchesStart } from "../process.ts";
import type { RuntimeStatusStyle } from "./status-preview.ts";
import {
  changeObservation,
  type AttemptBinding,
  type Guidance,
  type Recording,
  type RuntimeObservation,
} from "./observation.ts";
import { ExecutionStore, type Execution } from "./store.ts";
import { ExecutionPhase } from "./phase.ts";
import { statusLine } from "./status.ts";

const guidanceState: Record<Guidance["state"], string> = {
  queued: "Queued",
  sending: "Queued",
  sent: "Queued in Pi",
  accepted: "Accepted by Pi",
  expired: "Worker ended before delivery",
  unconfirmed: "Acceptance unconfirmed",
};

export class RuntimeWorkerView {
  private readonly id: string;
  private binding: AttemptBinding | undefined;
  private recording: Recording | undefined;
  private attempt: Execution;
  private events: ReturnType<RuntimeObservation["output"]> = [];
  private guidance: Guidance[] = [];
  private launches: string[] = [];
  private refreshGeneration = 0;
  private live = false;
  private notice: string | undefined;
  private unavailable: string | undefined;
  private before: number | undefined;
  private offset = 0;
  private maximum = 0;
  private input: { field: Input; worker: string } | undefined;
  private busy = false;

  constructor(
    attempt: Execution,
    private readonly theme: RuntimeStatusStyle,
    private readonly redraw: () => void,
    private readonly back: () => void,
  ) {
    this.id = attempt.id;
    this.attempt = attempt;
    if (attempt.launchToken !== undefined) this.binding = { id: attempt.id, token: attempt.launchToken };
  }

  async refresh(): Promise<void> {
    const generation = ++this.refreshGeneration;
    try {
      const store = new ExecutionStore(undefined, true);
      try {
        const attempt = store.attempt(this.id);
        this.launches = store.observation.launches(this.id);
        if (attempt.launchToken !== undefined && !this.launches.includes(attempt.launchToken))
          this.launches.unshift(attempt.launchToken);
        const token = this.binding?.token ?? this.launches[0];
        this.attempt = attempt;
        if (token === undefined) return;
        const binding = { id: this.id, token };
        this.binding = binding;
        const recording = store.observation.recording(binding);
        const live =
          recording?.state === "recording" &&
          binding.token === attempt.launchToken &&
          !attempt.launchSettled &&
          attempt.pid !== undefined &&
          attempt.started !== undefined &&
          (await processMatchesStart(attempt.pid, attempt.started));
        if (generation !== this.refreshGeneration) return;
        this.recording = recording;
        this.events = store.observation.output(binding, this.before);
        this.live = live;
        this.guidance = store.observation.guidance(binding, live ? recording.worker : null);
        this.unavailable = undefined;
      } finally {
        store.close();
      }
    } catch (error) {
      if (generation === this.refreshGeneration) {
        this.live = false;
        this.unavailable = processFailure(error).message;
      }
    } finally {
      this.redraw();
    }
  }

  private get canChange(): boolean {
    return this.live && [ExecutionPhase.Running, ExecutionPhase.Reviewing].includes(this.attempt.phase);
  }

  private report(error: unknown): void {
    this.notice = processFailure(error).message;
  }

  private refreshView(): void {
    void this.refresh().catch((error: unknown) => {
      this.report(error);
    });
  }

  private moveLaunch(offset: number): void {
    if (this.binding === undefined || this.busy) return;
    const index = this.launches.indexOf(this.binding.token);
    const token = index < 0 ? undefined : this.launches[index + offset];
    if (token === undefined) return;
    this.binding = { id: this.id, token };
    this.before = undefined;
    this.offset = 0;
    this.recording = undefined;
    this.events = [];
    this.guidance = [];
    this.notice = undefined;
    this.live = false;
    this.refreshView();
  }

  private change(request: Parameters<typeof changeObservation>[2]): void {
    const binding = this.binding;
    if (binding === undefined || this.busy) return;
    this.busy = true;
    void (async () => {
      try {
        const store = new ExecutionStore();
        try {
          await changeObservation(store, binding, request);
        } finally {
          store.close();
        }
        this.input = undefined;
        this.notice = undefined;
      } catch (error) {
        this.notice = processFailure(error).message;
      } finally {
        this.busy = false;
        await this.refresh();
      }
    })().catch((error: unknown) => {
      this.report(error);
    });
  }

  handleInput(key: string): void {
    if (this.input !== undefined) {
      if (this.busy) return;
      if (matchesKey(key, "escape")) this.input = undefined;
      else if (matchesKey(key, "enter")) this.change({ text: this.input.field.getValue(), worker: this.input.worker });
      else this.input.field.handleInput(key);
    } else if (matchesKey(key, "escape")) this.back();
    else if (matchesKey(key, "a") && this.canChange)
      this.change({ attendance: this.attempt.attendance === "attended" ? "unattended" : "attended" });
    else if (matchesKey(key, "s") && this.canChange && this.recording?.worker != null) {
      this.input = { field: new Input({ prompt: "Guidance › " }), worker: this.recording.worker };
    } else if (matchesKey(key, "pageUp")) this.offset = Math.min(this.maximum, this.offset + 10);
    else if (matchesKey(key, "pageDown")) this.offset = Math.max(0, this.offset - 10);
    else if (matchesKey(key, "h")) this.moveLaunch(1);
    else if (matchesKey(key, "l")) this.moveLaunch(-1);
    else if (matchesKey(key, "[") && this.events.length >= 250) {
      this.before = this.events[0]?.sequence;
      this.offset = 0;
      this.refreshView();
    } else if (matchesKey(key, "]") || matchesKey(key, "end")) {
      this.before = undefined;
      this.offset = 0;
      this.refreshView();
    }
    this.redraw();
  }

  render(width: number, height: number): string[] {
    const recording = this.recording;
    const state =
      this.unavailable !== undefined
        ? `Recording unavailable · ${this.unavailable}`
        : recording === undefined
          ? "Recording unavailable for this launch"
          : recording.state === "failed"
            ? (recording.error ?? "Recording failed")
            : this.live
              ? `Live · ${this.attempt.phase}`
              : recording.state === "finished"
                ? "Retained transcript"
                : "Live view unavailable · retained output follows";
    const currentLaunch = this.binding?.token === this.attempt.launchToken;
    const mode = this.attempt.attendance === "attended" ? "Attended" : "Unattended";
    const head = [
      this.theme.bold(statusLine(this.attempt.bead?.title ?? this.id)),
      this.theme.info(statusLine(`${state} · ${currentLaunch ? mode : "Previous launch"}`)),
    ];
    const tail: string[] = [];
    if (currentLaunch && !this.live && this.attempt.verification !== undefined)
      tail.push(
        statusLine(
          `Verification · ${this.attempt.verification.exitCode === 0 ? "Passed" : (this.attempt.verification.reason ?? "See execution evidence")}`,
        ),
      );
    if (currentLaunch && !this.live && this.attempt.review !== undefined)
      tail.push(statusLine(`Independent review · ${this.attempt.review.split("\n")[0] ?? ""}`));
    if (this.guidance[0] !== undefined)
      tail.push(this.theme.info(`Guidance · ${guidanceState[this.guidance[0].state]}`));
    if (this.notice !== undefined) tail.push(this.theme.error(statusLine(this.notice)));
    const controls = [
      "Esc back",
      ...(this.canChange ? ["a attendance"] : []),
      ...(this.canChange && recording?.worker != null ? ["s steer"] : []),
      ...(this.launches.length > 1 ? ["h/l launches"] : []),
      "PgUp/PgDn scroll",
      ...(this.events.length >= 250 || this.before !== undefined ? ["[ older · ] latest"] : []),
    ];
    tail.push(
      ...(this.input === undefined ? [this.theme.muted(controls.join(" · "))] : this.input.field.render(width)),
    );

    const chunks: string[] = [];
    let priorRole: string | undefined;
    for (const event of this.events) {
      if (event.kind === "text" && event.role === priorRole && chunks.length > 0) {
        const last = chunks.length - 1;
        chunks[last] = (chunks[last] ?? "") + event.text;
      } else {
        const label = event.kind === "guidance" ? "operator" : event.role;
        chunks.push(`${this.theme.muted(`[${label}]`)} ${event.text}`);
      }
      priorRole = event.kind === "text" ? event.role : undefined;
    }
    const lines = chunks.flatMap((chunk) => wrapTextWithAnsi(chunk, Math.max(1, width)));
    const available = Math.max(0, height - head.length - tail.length);
    this.maximum = Math.max(0, lines.length - available);
    this.offset = Math.min(this.maximum, this.offset);
    const end = Math.max(0, lines.length - this.offset);
    const visible = lines.slice(Math.max(0, end - available), end);
    return [...head, ...visible, ...Array<string>(available - visible.length).fill(""), ...tail].slice(0, height);
  }
}
