import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  DynamicBorder,
  getMarkdownTheme,
  initTheme,
  SettingsManager,
  ToolExecutionComponent,
  type Theme,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
  Editor,
  isKeyRelease,
  KeybindingsManager,
  Markdown,
  matchesKey,
  ProcessTerminal,
  setKeybindings,
  truncateToWidth,
  TUI_KEYBINDINGS,
  TuiAltScreen,
  wrapTextWithAnsi,
  type Component,
  type EditorTheme,
  type TUI,
} from "@earendil-works/pi-tui";
import { join } from "node:path";
import { packageRoot } from "../package-resources.ts";
import { processFailure, processMatchesStart } from "../process.ts";
import {
  changeObservation,
  type AttemptBinding,
  type Guidance,
  type ObservationRole,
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
type Transcript = ReturnType<RuntimeObservation["output"]>;
type TranscriptItem = Component | string;
const toolExpansionKey = "ctrl+o";

interface PiThemeApi {
  theme: Theme;
  getEditorTheme(): EditorTheme;
  getTerminalTheme(): "light" | "dark";
  resolveThemeSetting(setting: string | undefined, terminal: "light" | "dark"): string | undefined;
  loadThemeFromPath(path: string): Theme;
  getThemeByName(name: string): Theme | undefined;
  setThemeInstance(theme: Theme): void;
}

function isPiThemeApi(value: unknown): value is PiThemeApi {
  return (
    typeof value === "object" &&
    value !== null &&
    "theme" in value &&
    [
      "getEditorTheme",
      "getTerminalTheme",
      "resolveThemeSetting",
      "loadThemeFromPath",
      "getThemeByName",
      "setThemeInstance",
    ].every((name) => typeof Reflect.get(value, name) === "function")
  );
}

// Pi exposes chat widgets publicly and keeps their theme loader in the pinned package.
const themeModule = new URL(
  "./modes/interactive/theme/theme.js",
  import.meta.resolve("@earendil-works/pi-coding-agent"),
);
const themeExports: unknown = await import(themeModule.href);
if (!isPiThemeApi(themeExports)) throw new Error("The installed Pi package does not provide its chat theme loader");
const piTheme = themeExports;

export class RuntimeWorkerView {
  private readonly id: string;
  private binding: AttemptBinding | undefined;
  private recording: Recording | undefined;
  private attempt: Execution;
  private events: Transcript = [];
  private transcript: TranscriptItem[] = [];
  private guidance: Guidance[] = [];
  private launches: string[] = [];
  private refreshGeneration = 0;
  private live = false;
  private notice: string | undefined;
  private unavailable: string | undefined;
  private before: number | undefined;
  private offset = 0;
  private maximum = 0;
  private input: Editor | undefined;
  private busy = false;
  private toolsExpanded = false;
  private readonly settings = SettingsManager.create(process.cwd());
  private readonly markdownTheme: ReturnType<typeof getMarkdownTheme>;
  private readonly border: DynamicBorder;
  private readonly renderers = new Map(
    [
      createBashToolDefinition,
      createEditToolDefinition,
      createFindToolDefinition,
      createGrepToolDefinition,
      createLsToolDefinition,
      createReadToolDefinition,
      createWriteToolDefinition,
    ].map((create) => {
      const definition = create(process.cwd());
      return [definition.name, definition] as const;
    }),
  );

  constructor(
    attempt: Execution,
    private readonly tui: TUI,
    private readonly redraw: () => void,
    private readonly back: () => void,
    private readonly pinnedToken?: string,
  ) {
    this.id = attempt.id;
    this.attempt = attempt;
    setKeybindings(
      new KeybindingsManager({
        ...TUI_KEYBINDINGS,
        "app.tools.expand": { defaultKeys: toolExpansionKey, description: "Toggle tool output" },
      }),
    );
    const token = pinnedToken ?? attempt.launchToken;
    if (token !== undefined) this.binding = { id: attempt.id, token };
    const name = piTheme.resolveThemeSetting(this.settings.getTheme(), piTheme.getTerminalTheme());
    if (name === "sage-midnight" && piTheme.getThemeByName(name) === undefined)
      piTheme.setThemeInstance(piTheme.loadThemeFromPath(join(packageRoot, "resources/sage-midnight.json")));
    else initTheme(name);
    this.markdownTheme = getMarkdownTheme();
    this.border = new DynamicBorder(this.markdownTheme.hr);
  }

  get settled(): boolean {
    return (
      this.pinnedToken !== undefined && (this.pinnedToken !== this.attempt.launchToken || this.attempt.launchSettled)
    );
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
        const events = store.observation.output(binding, this.before);
        if (
          events[0]?.sequence !== this.events[0]?.sequence ||
          events.at(-1)?.sequence !== this.events.at(-1)?.sequence
        ) {
          this.events = events;
          this.buildTranscript();
        }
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
    if (this.binding === undefined || this.busy || this.pinnedToken !== undefined) return;
    const index = this.launches.indexOf(this.binding.token);
    const token = index < 0 ? undefined : this.launches[index + offset];
    if (token === undefined) return;
    this.binding = { id: this.id, token };
    this.before = undefined;
    this.offset = 0;
    this.recording = undefined;
    this.events = [];
    this.transcript = [];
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
        if ("text" in request) this.input?.setText(request.text);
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
      else this.input.handleInput(key);
    } else if (matchesKey(key, "escape")) this.back();
    else if (matchesKey(key, "a") && this.canChange)
      this.change({ attendance: this.attempt.attendance === "attended" ? "unattended" : "attended" });
    else if (matchesKey(key, "s") && this.canChange && this.recording?.worker != null) {
      const worker = this.recording.worker;
      const field = new Editor(this.tui, piTheme.getEditorTheme(), { paddingX: this.settings.getEditorPaddingX() });
      field.focused = true;
      field.onSubmit = (text) => {
        this.change({ text, worker });
      };
      this.input = field;
    } else if (matchesKey(key, toolExpansionKey)) {
      this.toolsExpanded = !this.toolsExpanded;
      for (const item of this.transcript)
        if (item instanceof ToolExecutionComponent) item.setExpanded(this.toolsExpanded);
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

  private buildTranscript(): void {
    const items: (TranscriptItem | { message: string })[] = [];
    const tools = new Map<string, ToolExecutionComponent>();
    const messages = new Map<string, { message: string }>();
    const pad = this.settings.getOutputPad();
    let legacy: { role: ObservationRole; block: { message: string } } | undefined;
    for (const event of this.events) {
      const detail = event.presentation;
      if (event.kind === "text") {
        if (detail?.kind === "message") {
          legacy = undefined;
          let block = messages.get(detail.id);
          if (block === undefined) {
            block = { message: "" };
            messages.set(detail.id, block);
            items.push(block);
          }
          block.message += event.text;
        } else {
          if (legacy?.role !== event.role) {
            legacy = { role: event.role, block: { message: "" } };
            items.push(legacy.block);
          }
          legacy.block.message += event.text;
        }
        continue;
      }
      legacy = undefined;
      if (detail?.kind === "call") {
        const card = new ToolExecutionComponent(
          detail.name,
          detail.id,
          detail.args,
          { showImages: false, outputPad: pad },
          this.renderers.get(detail.name.replace(/^base_/u, "")),
          this.tui,
          this.attempt.checkout?.path ?? process.cwd(),
        );
        card.markExecutionStarted();
        card.setArgsComplete();
        card.setExpanded(this.toolsExpanded);
        tools.set(`${event.role}:${detail.id}`, card);
        items.push(card);
      } else if (detail?.kind === "result") {
        const card = tools.get(`${event.role}:${detail.id}`);
        if (card === undefined) items.push(event.text);
        else
          card.updateResult({
            content: [{ type: "text", text: detail.content }],
            details: detail.details,
            isError: detail.isError,
          });
      } else if (event.kind === "guidance") {
        items.push(new UserMessageComponent(event.text, this.markdownTheme, pad));
      } else {
        items.push(event.text);
      }
    }
    this.transcript = items.map((item) =>
      typeof item !== "string" && "message" in item
        ? new Markdown(item.message, pad, 1, this.markdownTheme, { color: (value) => piTheme.theme.fg("text", value) })
        : item,
    );
  }

  render(width: number, height: number): string[] {
    if (width < 12 || height < 7) return [truncateToWidth("Resize terminal", width)];
    const recording = this.recording;
    const state =
      this.unavailable !== undefined
        ? `Recording unavailable · ${this.unavailable}`
        : recording === undefined
          ? this.attempt.phase === ExecutionPhase.Launching && this.binding?.token === this.attempt.launchToken
            ? "Waiting for recording"
            : "Recording unavailable for this launch"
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
      this.markdownTheme.bold(statusLine(this.attempt.bead?.title ?? this.id)),
      this.markdownTheme.quote(statusLine(`${state} · ${currentLaunch ? mode : "Previous launch"}`)),
      ...this.border.render(width),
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
      tail.push(this.markdownTheme.quote(`Guidance · ${guidanceState[this.guidance[0].state]}`));
    if (this.notice !== undefined) tail.push(statusLine(this.notice));
    const controls = [
      this.pinnedToken === undefined ? "Esc back" : "Esc close view",
      ...(this.canChange ? ["a attendance"] : []),
      ...(this.canChange && recording?.worker != null ? ["s steer"] : []),
      ...(this.pinnedToken === undefined && this.launches.length > 1 ? ["h/l launches"] : []),
      "Ctrl+O tools",
      "PgUp/PgDn scroll",
      ...(this.events.length >= 250 || this.before !== undefined ? ["[ older · ] latest"] : []),
    ];
    tail.push(
      ...(this.input === undefined
        ? [...this.border.render(width), this.markdownTheme.quote(controls.join(" · "))]
        : ["Guidance · Enter send · Esc cancel", ...this.input.render(width)]),
    );

    const lines = this.transcript.flatMap((item) =>
      typeof item === "string" ? wrapTextWithAnsi(this.markdownTheme.quote(item), width) : item.render(width),
    );
    const visibleTail = tail.slice(-height);
    const visibleHead = head.slice(0, height - visibleTail.length);
    const available = height - visibleHead.length - visibleTail.length;
    this.maximum = Math.max(0, lines.length - available);
    this.offset = Math.min(this.maximum, this.offset);
    const end = Math.max(0, lines.length - this.offset);
    const visible = lines.slice(Math.max(0, end - available), end);
    return [...visibleHead, ...visible, ...Array<string>(available - visible.length).fill(""), ...visibleTail].map(
      (line) => truncateToWidth(line, width),
    );
  }
}

export async function showRuntimeWorker(id: string, token: string): Promise<void> {
  const store = new ExecutionStore(undefined, true);
  let attempt: Execution;
  try {
    attempt = store.attempt(id);
  } finally {
    store.close();
  }
  if (attempt.launchToken !== token || attempt.launchSettled) return;
  const terminal = new ProcessTerminal();
  const tui = new TuiAltScreen(terminal, true);
  const lifecycle = new AbortController();
  const close = () => {
    lifecycle.abort();
  };
  const view = new RuntimeWorkerView(
    attempt,
    tui,
    () => {
      if (!lifecycle.signal.aborted) tui.requestRender();
    },
    close,
    token,
  );
  let refreshing = false;
  const refresh = async () => {
    if (refreshing || lifecycle.signal.aborted) return;
    refreshing = true;
    try {
      await view.refresh();
      if (view.settled) close();
    } finally {
      refreshing = false;
    }
  };
  const surface = {
    capturesViewportInput: true,
    render: (width: number) => view.render(width, terminal.rows),
    invalidate() {},
    handleInput(input: string) {
      if (!isKeyRelease(input)) view.handleInput(input);
    },
  };
  tui.addChild(surface);
  tui.setFocus(surface);
  const stopped = new Promise<void>((resolve) => {
    lifecycle.signal.addEventListener(
      "abort",
      () => {
        resolve();
      },
      { once: true },
    );
  });
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.once(signal, close);
  const timer = setInterval(() => {
    refresh().catch((error: unknown) => {
      close();
      console.error(processFailure(error).message);
    });
  }, 650);
  try {
    tui.start();
    await refresh();
    await stopped;
  } finally {
    clearInterval(timer);
    for (const signal of signals) process.off(signal, close);
    tui.stop();
  }
}
