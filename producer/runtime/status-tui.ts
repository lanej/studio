import { matchesPaneKey, paneKeyHint, paneKeyPair } from "@lanej/indie/components/pane-keybindings.ts";
import { loadConfig } from "@lanej/indie/config.ts";
import sageUI from "@lanej/indie/resources/sage-terminal-ui.json" with { type: "json" };
import {
  backgroundAnsi,
  foregroundAnsi,
  getTerminalColorMode,
  isKeyRelease,
  parseColor,
  ProcessTerminal,
  TuiAltScreen,
  styleTextWithAnsi,
  truncateToWidth,
  visibleWidth,
  type TUI,
} from "@earendil-works/pi-tui";
import { createStatusBoard, type StatusColumn, type StatusItem, type StatusMark } from "@lanej/pi-components";
import { basename } from "node:path";
import sage from "@lanej/indie/resources/sage-midnight.json" with { type: "json" };
import { ExecutionPhase } from "@lanej/indie/execution/phase.ts";
import { readRuntimeStatus, runtimeAttemptGroups, statusLine, type RuntimeStatus } from "./status.ts";
import { dashboardOverview } from "./status-overview.ts";
import type { Execution } from "@lanej/indie/execution/store.ts";
import { RuntimeTaskPreview, type RuntimeStatusStyle } from "./status-preview.ts";
import { activeWorkerPanes, dashboardZellij, type ActiveWorkerPane } from "./worker-terminal.ts";
import { RuntimeWorkerView } from "./worker-view.ts";

const active = {
  glyph: sageUI.states["execution.running"],
  tone: "accent",
} as const;
const idle = {
  glyph: sageUI.states["execution.queued"],
  tone: "muted",
} as const;
const warning = {
  glyph: sageUI.states["execution.input"],
  tone: "warning",
} as const;
const error = {
  glyph: sageUI.states["execution.blocked"],
  tone: "error",
} as const;
const successful = {
  glyph: sageUI.states["execution.succeeded"],
  tone: "success",
} as const;

const phaseMarks = {
  [ExecutionPhase.Queued]: { ...idle, label: "Queued" },
  [ExecutionPhase.Claiming]: { ...active, label: "Claiming" },
  [ExecutionPhase.Allocating]: { ...active, label: "Allocating" },
  [ExecutionPhase.Launching]: { ...active, label: "Launching" },
  [ExecutionPhase.Running]: { ...active, label: "Running" },
  [ExecutionPhase.Reviewing]: { ...active, label: "Reviewing" },
  [ExecutionPhase.Integrating]: { ...active, label: "Integrating" },
  [ExecutionPhase.Delivery]: { ...warning, label: "Delivery pending" },
  [ExecutionPhase.Waiting]: { ...warning, label: "Correction pending" },
  [ExecutionPhase.AwaitingDecision]: { ...warning, label: "Decision needed" },
  [ExecutionPhase.Complete]: { ...successful, label: "Complete" },
  [ExecutionPhase.Retired]: { ...idle, label: "Retired" },
  [ExecutionPhase.Parked]: { ...error, label: "Needs review" },
  [ExecutionPhase.Uncertain]: { ...error, label: "Uncertain" },
} satisfies Record<ExecutionPhase, StatusMark>;

function details(fields: readonly (readonly [string, string | number | undefined])[]): string {
  return fields
    .flatMap(([label, value]) => (value === undefined || value === "" ? [] : [`${label}  ${String(value)}`]))
    .join("\n");
}

function attemptItem(attempt: Execution, href?: string): StatusItem {
  const title = attempt.bead?.title.trim() ?? "";
  return {
    id: attempt.id,
    label: title === "" ? (attempt.bead?.id ?? "Unclaimed attempt") : title,
    href,
    summary: title === "" ? undefined : attempt.bead?.id,
    status: phaseMarks[attempt.phase],
  };
}

function columns(snapshot: RuntimeStatus, panes: ReadonlyMap<string, ActiveWorkerPane>): StatusColumn[] {
  const { attention, inProgress, completed, retired } = runtimeAttemptGroups(snapshot.attempts);
  const activeIds = new Set([...snapshot.activeWorkers, ...snapshot.activeReviewers]);
  const activeAttempts = inProgress.filter(({ id }) => activeIds.has(id));
  const projectNames = new Map(snapshot.projects.map(({ id, root }) => [id, root === "/" ? root : basename(root)]));
  const { supervisor, allocationOwner } = snapshot;
  return [
    {
      id: "attempts",
      title: "Attempts",
      counts: [
        { label: "attention", value: attention.length, tone: "warning" },
        { label: "active", value: activeAttempts.length, tone: "accent" },
        {
          label: "other",
          value: inProgress.length - activeAttempts.length,
          tone: "muted",
        },
        { label: "complete", value: completed.length, tone: "success" },
        ...((snapshot.omittedAttempts ?? 0) > 0
          ? [{ label: "omitted", value: snapshot.omittedAttempts ?? 0, tone: "muted" as const }]
          : []),
      ],
      groups: [
        {
          id: "attention",
          label: "Needs attention",
          items: attention.map((attempt) => attemptItem(attempt)),
        },
        {
          id: "active",
          label: "Active workers and reviews",
          items: activeAttempts.map((attempt) => attemptItem(attempt, panes.get(attempt.id)?.href)),
        },
        {
          id: "in-progress",
          label: "Other unfinished",
          items: inProgress.filter(({ id }) => !activeIds.has(id)).map((attempt) => attemptItem(attempt)),
        },
        {
          id: "complete",
          label: "Completed",
          collapsed: true,
          items: completed.map((attempt) => attemptItem(attempt)),
        },
        {
          id: "retired",
          label: "Retired",
          collapsed: true,
          items: retired.map((attempt) => attemptItem(attempt)),
        },
      ].filter((group) => group.items.length > 0),
      emptyMessage: snapshot.dashboardUnavailable
        ? "Dashboard snapshot unavailable"
        : (snapshot.omittedAttempts ?? 0) > 0
          ? "No attempts fit in this snapshot"
          : "No retained attempts",
    },
    {
      id: "runtime",
      title: "Runtime & projects",
      groups: [
        {
          id: "ownership",
          label: "Ownership",
          items: [
            {
              id: "supervisor",
              label: "Supervisor",
              summary: snapshot.dashboardUnavailable
                ? `Scheduler ${snapshot.schedulerState ?? "unknown"}`
                : supervisor === null
                  ? undefined
                  : `PID ${String(supervisor.pid)}`,
              status: snapshot.live
                ? (supervisor?.stop === true || snapshot.schedulerState === "stopping")
                  ? { ...warning, label: "Stop requested" }
                  : { ...successful, label: "Live" }
                : {
                    ...idle,
                    label: supervisor === null ? "None recorded" : "Not live",
                  },
              details: details([
                ["Supervisor", supervisor?.id],
                ["PID", supervisor?.pid],
                ["Recorded start (UTC)", supervisor?.started],
                ["Admission stop requested", supervisor === null ? undefined : supervisor.stop ? "yes" : "no"],
              ]),
            },
            {
              id: "allocation",
              label: "Allocation",
              status:
                allocationOwner === null ? { ...idle, label: "No owner" } : { ...warning, label: "Owner recorded" },
              details: details([
                ["Owner", allocationOwner?.id],
                ["Attempt", allocationOwner?.attempt],
                ["Recorded PID", allocationOwner?.pid],
                ["Recorded start (UTC)", allocationOwner?.started],
              ]),
            },
          ],
        },
        {
          id: "projects",
          label: `Enrolled projects (${String(snapshot.projects.length)})`,
          items: snapshot.projects.map(({ id, root, profile, profileDigest, mergePolicy }) => ({
            id,
            label: projectNames.get(id) ?? root,
            summary: profile,
            status: mergePolicy.enabled ? { ...active, label: "Auto-merge on" } : { ...idle, label: "Auto-merge off" },
            details: details([
              ["Project", id],
              ["Root", root],
              ["Legacy profile", profile],
              ["Profile digest", profileDigest],
              ["Merge policy", `Auto-merge ${mergePolicy.enabled ? "on" : "off"} (${mergePolicy.origin})`],
              ["Override reason", mergePolicy.override?.reason],
              ["Override actor", mergePolicy.override?.actor],
            ]),
          })),
        },
      ],
    },
  ];
}

async function createRuntimeDashboard(
  initial: RuntimeStatus,
  tui: TUI,
  onClose: () => void,
  reject: (error: unknown) => void,
  loadStatus: () => Promise<RuntimeStatus>,
) {
  const config = await loadConfig();
  const keys = config.keybindings.runtimeStatus;
  const zellij = await dashboardZellij();
  let panes = zellij === undefined ? new Map<string, ActiveWorkerPane>() : await activeWorkerPanes(initial);
  const { terminal } = tui;
  function openUrl(href: string): void {
    if (preview !== undefined || workerView !== undefined) return;
    for (const [id, target] of panes) {
      if (target.href !== href) continue;
      void openPane(id).catch(reject);
      break;
    }
  }
  const mode = getTerminalColorMode();
  const foreground = (value: string) => foregroundAnsi(parseColor(value), mode);
  const background = (value: string) => backgroundAnsi(parseColor(value), mode);
  const paint = (value: string) => {
    const ansi = foreground(value);
    return (text: string) => styleTextWithAnsi(text, ansi, undefined, {});
  };
  const selected = background(sage.colors.selectedBg);
  const baseForeground = foreground(sage.colors.text);
  const baseBackground = background(sage.export.pageBg);
  const style: RuntimeStatusStyle = {
    inverse: (text) => styleTextWithAnsi(text, undefined, undefined, { inverse: true }),
    accent: paint(sage.colors.accent),
    muted: paint(sage.colors.muted),
    bold: (text) => styleTextWithAnsi(text, foreground(sage.colors.userMessageText), undefined, { bold: true }),
    success: paint(sage.colors.success),
    warning: paint(sage.colors.warning),
    error: paint(sage.colors.error),
    review: paint(sage.colors.thinkingHigh),
    info: paint(sage.colors.syntaxFunction),
    attention: paint(config.display.theme?.vars?.["statusAttention"] ?? sage.vars.statusAttention),
    off: paint(sage.colors.thinkingOff),
    priority: paint(sage.colors.syntaxNumber),
    selected: (text) => styleTextWithAnsi(text, undefined, selected, {}),
  };
  const runtimeTitle = "Producer";
  const title = `${paint(sage.colors.mdLink)("\u{F0FCE}")} ${style.bold(runtimeTitle)}`;
  const surface = (lines: readonly string[], width: number): string[] =>
    Array.from({ length: terminal.rows }, (_, index) => {
      const line = truncateToWidth(lines[index] ?? "", width, "", true)
        .replaceAll("\x1b[0m", `\x1b[0m${baseForeground}${baseBackground}`)
        .replaceAll("\x1b[39m", baseForeground)
        .replaceAll("\x1b[49m", baseBackground);
      return styleTextWithAnsi(line, baseForeground, baseBackground, {});
    });
  const lifecycle = new AbortController();
  let refreshing = false;
  let snapshot = initial;
  let preview: RuntimeTaskPreview | undefined;
  let workerView: RuntimeWorkerView | undefined;
  let refreshingWorker = false;
  let previewId: string | undefined;
  let stale: string | undefined;
  let paneError: string | undefined;
  let jumping = false;
  const close = () => {
    lifecycle.abort();
    onClose();
  };
  let boardHeight = terminal.rows;
  const board = createStatusBoard({
    title: runtimeTitle,
    columns: columns(initial, panes),
    theme: style,
    height: () => boardHeight,
    requestRender: () => {
      tui.requestRender();
    },
    onClose: close,
    controls: {
      matches: (input, action) => matchesPaneKey(input, keys[action]),
      hint: (inspecting, expanded) => {
        const move = paneKeyPair(keys.up, keys.down);
        const page = paneKeyPair(keys.pageUp, keys.pageDown);
        return [
          ...(expanded
            ? [
                move === "" ? "" : `${move} ${inspecting ? "scroll" : "row"}`,
                page === "" ? "" : `${page} page`,
                ...(inspecting
                  ? []
                  : [paneKeyHint(keys.switchColumn, "column"), paneKeyHint(keys.activate, "inspect/fold")]),
              ]
            : []),
          paneKeyHint(inspecting ? keys.back : keys.close, inspecting ? "back" : "close"),
          paneKeyHint(keys.help, "keys"),
        ]
          .filter(Boolean)
          .join(" · ");
      },
    },
  });
  const openPane = async (id: string) => {
    const target = panes.get(id);
    if (target === undefined || zellij === undefined || jumping) return;
    jumping = true;
    paneError = undefined;
    try {
      const caller = await dashboardZellij();
      const fresh = caller === undefined ? undefined : (await activeWorkerPanes(await loadStatus())).get(id);
      if (lifecycle.signal.aborted) return;
      if (
        caller?.identity !== zellij.identity ||
        fresh?.href !== target.href ||
        fresh.session !== target.session ||
        fresh.socket !== target.socket
      )
        throw new Error("The worker pane changed or is no longer available");
      await caller.switchToPane(fresh.session, fresh.pane);
    } catch (cause) {
      paneError = statusLine(cause instanceof Error ? cause.message : String(cause));
    } finally {
      jumping = false;
      if (!lifecycle.signal.aborted) tui.requestRender();
    }
  };
  const refresh = async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      const refreshed = await loadStatus();
      const workerPanes = zellij === undefined ? panes : await activeWorkerPanes(refreshed);
      if (lifecycle.signal.aborted) return;
      snapshot = refreshed;
      panes = workerPanes;
      const selected = refreshed.attempts.find(({ id }) => id === previewId);
      if (selected !== undefined) preview?.update(selected);
      board.setColumns(columns(snapshot, panes));
      stale = undefined;
    } catch (cause) {
      stale = statusLine(cause instanceof Error ? cause.message : String(cause));
    } finally {
      refreshing = false;
      if (!lifecycle.signal.aborted) tui.requestRender();
    }
  };
  const requestRefresh = () => {
    void refresh().catch(reject);
  };
  const refreshWorker = () => {
    if (workerView === undefined || refreshingWorker) return;
    refreshingWorker = true;
    void workerView
      .refresh()
      .finally(() => {
        refreshingWorker = false;
      })
      .catch(reject);
  };
  const view = {
    capturesViewportInput: true,
    handleInput(input: string) {
      if (isKeyRelease(input)) return;
      if (workerView !== undefined) {
        workerView.handleInput(input);
        return;
      }
      if (preview !== undefined) {
        preview.handleInput(input);
        return;
      }
      const selection = matchesPaneKey(input, keys.activate) ? board.selection() : undefined;
      if (selection?.columnId === "attempts" && selection.itemId !== undefined) {
        const attempt = snapshot.attempts.find(({ id }) => id === selection.itemId);
        if (attempt === undefined) return;
        const root = snapshot.projects.find(({ id }) => id === attempt.project)?.root;
        previewId = attempt.id;
        preview = new RuntimeTaskPreview(
          attempt,
          root,
          (record) => phaseMarks[record.phase],
          style,
          tui,
          () => {
            if (!lifecycle.signal.aborted) tui.requestRender();
          },
          () => {
            preview = undefined;
            previewId = undefined;
            tui.requestRender();
          },
          config.keybindings.runtimeTask,
        );
        return;
      }
      if (matchesPaneKey(input, keys.refresh)) {
        paneError = undefined;
        requestRefresh();
      } else if (matchesPaneKey(input, keys.workerPane)) {
        const current = board.selection();
        if (current?.columnId === "attempts" && current.itemId !== undefined)
          void openPane(current.itemId).catch(reject);
      } else if (matchesPaneKey(input, keys.workerView)) {
        const current = board.selection();
        const attempt =
          current?.columnId === "attempts" ? snapshot.attempts.find(({ id }) => id === current.itemId) : undefined;
        if (attempt === undefined) return;
        workerView = new RuntimeWorkerView(
          attempt,
          tui,
          () => {
            if (!lifecycle.signal.aborted) tui.requestRender();
          },
          () => {
            workerView = undefined;
            tui.requestRender();
          },
        );
        refreshWorker();
      } else board.handleInput(input);
    },
    render(width: number) {
      if (workerView !== undefined) return workerView.render(width, terminal.rows);
      if (terminal.rows < 8 || width < 22)
        return surface([["Resize terminal", paneKeyHint(keys.close, "close")].filter(Boolean).join(" · ")], width);
      if (preview !== undefined) return surface(preview.render(width, terminal.rows), width);
      const notice = paneError ?? (stale === undefined ? undefined : `Stale · ${stale}`);
      const refreshWarning = notice === undefined ? [] : [truncateToWidth(style.error(notice), width)];
      const available = terminal.rows - refreshWarning.length;
      const overview = dashboardOverview(title, snapshot, style, width, available);
      // The overview replaces the board's built-in title row.
      boardHeight = available - overview.length + 1;
      const lines = board.render(width);
      const boardHint = lines.at(-1) ?? "";
      const gap = boardHeight - lines.length;
      const current = board.selection();
      const canJump = current?.columnId === "attempts" && current.itemId !== undefined && panes.has(current.itemId);
      const actions = [
        current?.columnId === "attempts" && current.itemId !== undefined
          ? paneKeyHint(keys.workerView, "worker view")
          : "",
        canJump ? paneKeyHint(keys.workerPane, "worker pane") : "",
        paneKeyHint(keys.refresh, "refresh"),
      ];
      let footer = boardHint;
      for (const action of actions.filter(Boolean).reverse()) {
        const candidate = [style.muted(action), footer].filter(Boolean).join(" · ");
        if (visibleWidth(candidate) <= width) footer = candidate;
      }
      return surface(
        [
          ...overview,
          ...lines.slice(1, -1),
          ...Array<string>(Math.max(0, gap)).fill(""),
          ...refreshWarning,
          truncateToWidth(footer, width),
        ],
        width,
      );
    },
    invalidate() {
      board.invalidate();
    },
  };
  const timer = setInterval(requestRefresh, config.display.refresh.runtime_status_ms);
  const workerTimer = setInterval(refreshWorker, config.display.refresh.worker_view_ms);
  const dispose = () => {
    lifecycle.abort();
    clearInterval(timer);
    clearInterval(workerTimer);
  };
  return { component: { ...view, dispose }, close, openUrl };
}

export async function showRuntimeStatus(initial: RuntimeStatus, loadStatus = readRuntimeStatus): Promise<void> {
  const terminal = new ProcessTerminal();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let openUrl: ((href: string) => void) | undefined;
  const tui = new TuiAltScreen(terminal, true, undefined, {
    mouse: (await dashboardZellij()) !== undefined,
    copyOnSelect: false,
    openUrl(href) {
      openUrl?.(href);
    },
  });
  const {
    component,
    close,
    openUrl: followLink,
  } = await createRuntimeDashboard(initial, tui, resolve, reject, loadStatus);
  openUrl = followLink;
  tui.addChild(component);
  tui.setFocus(component);
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  try {
    tui.start();
    await promise;
  } finally {
    component.dispose();
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
    tui.stop();
  }
}
