import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { attachedPaneHeight, framePaneRows, paintPaneLine, paneMouse } from "../components/floating-pane.ts";
import { matchesPaneKey, paneKeyHint, paneKeyPair, type PaneKeybindings } from "../components/pane-keybindings.ts";
import type { ActiveWorkerPane } from "../execution/worker-terminal.ts";
import sageUI from "../resources/sage-terminal-ui.json" with { type: "json" };

const groups = [
  {
    name: "Needs attention",
    tone: "warning",
    glyph: sageUI.states["execution.input"],
  },
  {
    name: "In progress",
    tone: "accent",
    glyph: sageUI.states["execution.running"],
  },
  { name: "Waiting", tone: "muted", glyph: sageUI.states["execution.queued"] },
  {
    name: "Verified",
    tone: "success",
    glyph: sageUI.states["execution.succeeded"],
  },
] as const;

export interface SupervisionBead {
  id: string | undefined;
  title: string;
  group: (typeof groups)[number]["name"];
  status: string;
  detail?: string | undefined;
}

export interface SupervisionPaneTarget {
  attempt: string;
  bead: string;
  title: string;
  role: "Worker" | "Reviewer";
  pane: ActiveWorkerPane;
}

interface SupervisionSnapshot {
  state: "Queuing" | "Supervising" | "Attention needed" | "Complete";
  title: string;
  root: string | undefined;
  complete: number;
  total: number;
  beads: readonly SupervisionBead[];
  noticePending: boolean;
  handoffNote?: string;
  panes?: readonly SupervisionPaneTarget[];
}

export function supervisionRows(snapshot: SupervisionSnapshot, width: number, theme: Pick<Theme, "fg" | "bold">) {
  const wrap = (text: string) => wrapTextWithAnsi(text, width);
  const clean = (text: string) => selectorText(text).replace(/\s+/gu, " ").trim();
  const tone: ThemeColor =
    snapshot.state === "Complete" ? "success" : snapshot.state === "Attention needed" ? "warning" : "accent";
  const progress = theme.fg(tone, theme.bold(`${String(snapshot.complete)}/${String(snapshot.total)} verified`));
  const buckets = groups.map((group) => ({
    ...group,
    beads: snapshot.beads.filter((bead) => bead.group === group.name),
  }));
  const counts = buckets
    .filter(({ name, beads }) => name !== "Verified" && beads.length > 0)
    .map(({ tone, name, beads }) => theme.fg(tone, `${String(beads.length)} ${name.toLowerCase()}`));
  const header = [
    ...wrap(theme.bold(clean(snapshot.title))),
    ...wrap([progress, ...counts].join(theme.fg("muted", "  ·  "))),
  ];
  const body = [];
  if (snapshot.handoffNote !== undefined) body.push(...wrap(theme.fg("warning", snapshot.handoffNote)));
  for (const group of buckets) {
    if (group.beads.length === 0) continue;
    if (body.length > 0) body.push("");
    body.push(...wrap(theme.fg(group.tone, theme.bold(`${group.glyph} ${group.name}`))));
    for (const bead of group.beads) {
      const title = theme.bold(clean(bead.title));
      const status = theme.fg(group.tone, bead.status);
      const combined = `${title}  ${status}`;
      body.push(...(visibleWidth(combined) <= width ? [combined] : [...wrap(title), ...wrap(status)]));
      const metadata = [bead.id, bead.detail]
        .filter((value): value is string => value !== undefined && value !== "")
        .map(clean);
      if (metadata.length > 0) body.push(...wrap(theme.fg("muted", metadata.join(" · "))));
    }
  }
  if (snapshot.root !== undefined || snapshot.noticePending) {
    body.push("", ...wrap(theme.bold("Handoff")));
    if (snapshot.root !== undefined) body.push(...wrap(theme.fg("muted", "Root bead  ") + clean(snapshot.root)));
    if (snapshot.noticePending) body.push(...wrap(theme.fg("muted", "Lead notification · awaiting receipt")));
  }
  return { header, body };
}

type GoalKeys = PaneKeybindings["supervision"] & Pick<PaneKeybindings["runtimeStatus"], "activate" | "workerPane">;
type ReadGoal = () => Promise<SupervisionSnapshot | undefined>;

export function supervisionPanel(
  tui: { terminal: { rows: number }; requestRender(): void },
  theme: Pick<Theme, "fg" | "bold" | "bg" | "getBgAnsi">,
  keys: GoalKeys,
  read: ReadGoal,
  done: (target: SupervisionPaneTarget | undefined) => void,
  refreshMs: number,
): Component & { dispose(): void } {
  let snapshot: SupervisionSnapshot | undefined;
  let statusUnavailable = false;
  let refreshing = false;
  let closed = false;
  let offset = 0;
  let maximum = 0;
  let choices: readonly SupervisionPaneTarget[] | undefined;
  let selected = 0;
  const finishRefresh = () => {
    refreshing = false;
    if (!closed) tui.requestRender();
  };
  const refresh = () => {
    if (refreshing || closed) return;
    refreshing = true;
    read().then(
      (current) => {
        snapshot = current;
        statusUnavailable = false;
        finishRefresh();
      },
      () => {
        statusUnavailable = true;
        finishRefresh();
      },
    );
  };
  refresh();
  const timer = setInterval(refresh, refreshMs);
  timer.unref();
  const available = () => (statusUnavailable || keys.workerPane.length === 0 ? [] : (snapshot?.panes ?? []));
  const activate = keys.activate.length > 0 ? keys.activate : keys.workerPane;
  const scroll = (delta: number) => {
    if (choices !== undefined) selected = Math.max(0, Math.min(choices.length - 1, selected + delta));
    else offset = Math.max(0, Math.min(maximum, offset + delta));
  };
  return {
    capturesViewportInput: true,
    invalidate() {},
    render(width) {
      const height = attachedPaneHeight(tui.terminal.rows) - 2;
      if (width < 8 || height < 2) return [];
      const inner = width - 4;
      const frame = (title: string, body: string[], hints: string[]) =>
        framePaneRows({
          title,
          body,
          footer: theme.fg("muted", truncateToWidth(hints.filter(Boolean).join(" · "), inner)),
          width,
          border: (line) => theme.fg("borderAccent", line),
        }).map((line) => paintPaneLine(theme, "userMessageBg", line));
      const move = paneKeyPair(keys.up, keys.down);
      if (choices !== undefined) {
        const start = Math.max(0, selected - height + 1);
        const body = choices.slice(start, start + height).map((target, index) => {
          const row = start + index;
          const focused = row === selected;
          const label = selectorText(`${target.bead} · ${target.title}`).replace(/\s+/gu, " ").trim();
          const text = `${focused ? "›" : " "} ${String(row + 1)}. ${target.role} · ${label}`;
          return theme.fg(focused ? "accent" : "text", focused ? theme.bold(text) : text);
        });
        return frame(theme.bold("Choose a worker pane"), body, [
          paneKeyHint(activate, "switch"),
          move === "" ? "" : `${move} select`,
          paneKeyHint(keys.close, "cancel"),
        ]);
      }
      const title =
        theme.bold("Supervision goal") + (snapshot === undefined ? "" : theme.fg("muted", ` · ${snapshot.state}`));
      const { header, body } =
        snapshot === undefined
          ? {
              header: [],
              body: wrapTextWithAnsi(
                statusUnavailable ? "Status unavailable" : refreshing ? "Reading goal…" : "No selected goal",
                inner,
              ),
            }
          : supervisionRows(snapshot, inner, theme);
      if (snapshot !== undefined && statusUnavailable)
        header.unshift(...wrapTextWithAnsi("Refresh failed · last observed", inner));
      const list = [...header, ...(header.length > 0 && body.length > 0 ? [""] : []), ...body];
      // Pi may clip the editor dock when other widgets are visible. Each row must be able to reach its top.
      maximum = Math.max(0, list.length - 1);
      offset = Math.min(offset, maximum);
      return frame(title, list.slice(offset, offset + height), [
        paneKeyHint(keys.close, "close"),
        available().length > 0 ? paneKeyHint(keys.workerPane, "worker pane") : "",
        maximum > 0 && move !== "" ? `${move} scroll` : "",
        paneKeyHint(keys.refresh, "refresh"),
      ]);
    },
    handleMouse(event) {
      return paneMouse(event, scroll);
    },
    handleInput(input) {
      if (isKeyRelease(input)) return;
      if (matchesPaneKey(input, keys.close)) {
        if (choices === undefined) {
          done(undefined);
          return;
        }
        choices = undefined;
      } else if (choices !== undefined && matchesPaneKey(input, activate)) {
        const target = choices[selected];
        if (target !== undefined) {
          done(target);
          return;
        }
      } else if (matchesPaneKey(input, keys.down)) scroll(1);
      else if (matchesPaneKey(input, keys.up)) scroll(-1);
      else if (choices === undefined && matchesPaneKey(input, keys.workerPane)) {
        const targets = available();
        if (targets.length === 1) {
          done(targets[0]);
          return;
        }
        if (targets.length > 1) {
          selected = 0;
          choices = targets;
        }
      } else if (matchesPaneKey(input, keys.refresh)) refresh();
      tui.requestRender();
    },
    dispose() {
      closed = true;
      clearInterval(timer);
    },
  };
}

export function showSupervision(
  ctx: { ui: Pick<ExtensionContext["ui"], "custom"> },
  keys: GoalKeys,
  read: ReadGoal,
  refreshMs: number,
) {
  return ctx.ui.custom<SupervisionPaneTarget | undefined>((tui, theme, _keys, done) =>
    supervisionPanel(tui, theme, keys, read, done, refreshMs),
  );
}
