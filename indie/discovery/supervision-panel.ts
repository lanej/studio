import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import {
  attachedPaneHeight,
  framePaneRows,
  paintPaneLine,
  paneMouse,
} from "../components/floating-pane.ts";
import sageUI from "../resources/sage-terminal-ui.json" with { type: "json" };
import {
  matchesPaneKey,
  paneKeyHint,
  paneKeyPair,
  type PaneKeybindings,
} from "../components/pane-keybindings.ts";

const groups = [
  { name: "Needs attention", tone: "warning", glyph: sageUI.states["execution.input"] },
  { name: "In progress", tone: "accent", glyph: sageUI.states["execution.running"] },
  { name: "Waiting", tone: "muted", glyph: sageUI.states["execution.queued"] },
  { name: "Verified", tone: "success", glyph: sageUI.states["execution.succeeded"] },
] as const;

export interface SupervisionBead {
  id: string | undefined;
  title: string;
  group: (typeof groups)[number]["name"];
  status: string;
  detail?: string | undefined;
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
}

export function supervisionRows(
  snapshot: SupervisionSnapshot,
  width: number,
  theme: Pick<Theme, "fg" | "bold">,
) {
  const wrap = (text: string) => wrapTextWithAnsi(text, width);
  const clean = (text: string) => selectorText(text).replace(/\s+/gu, " ").trim();
  const tone: ThemeColor =
    snapshot.state === "Complete"
      ? "success"
      : snapshot.state === "Attention needed"
        ? "warning"
        : "accent";
  const progress = theme.fg(
    tone,
    theme.bold(`${String(snapshot.complete)}/${String(snapshot.total)} verified`),
  );
  const buckets = groups.map((group) => ({
    ...group,
    beads: snapshot.beads.filter((bead) => bead.group === group.name),
  }));
  const counts = buckets
    .filter(({ name, beads }) => name !== "Verified" && beads.length > 0)
    .map(({ tone, name, beads }) =>
      theme.fg(tone, `${String(beads.length)} ${name.toLowerCase()}`),
    );
  const header = [
    ...wrap(theme.bold(clean(snapshot.title))),
    ...wrap([progress, ...counts].join(theme.fg("muted", "  ·  "))),
  ];
  const body = [];
  if (snapshot.handoffNote !== undefined) {
    body.push(...wrap(theme.fg("warning", snapshot.handoffNote)));
  }

  for (const group of buckets) {
    if (group.beads.length === 0) {
      continue;
    }

    if (body.length > 0) {
      body.push("");
    }

    body.push(...wrap(theme.fg(group.tone, theme.bold(`${group.glyph} ${group.name}`))));
    for (const bead of group.beads) {
      const title = theme.bold(clean(bead.title));
      const status = theme.fg(group.tone, bead.status);
      const combined = `${title}  ${status}`;
      body.push(
        ...(visibleWidth(combined) <= width ? [combined] : [...wrap(title), ...wrap(status)]),
      );
      const metadata = [bead.id, bead.detail]
        .filter((value): value is string => value !== undefined && value !== "")
        .map(clean);
      if (metadata.length > 0) {
        body.push(...wrap(theme.fg("muted", metadata.join(" · "))));
      }
    }
  }
  if (snapshot.root !== undefined || snapshot.noticePending) {
    body.push("", ...wrap(theme.bold("Handoff")));
    if (snapshot.root !== undefined) {
      body.push(...wrap(theme.fg("muted", "Root bead  ") + clean(snapshot.root)));
    }

    if (snapshot.noticePending) {
      body.push(...wrap(theme.fg("muted", "Lead notification · awaiting receipt")));
    }
  }

  return { header, body };
}

export async function showSupervision(
  ctx: ExtensionContext,
  read: () => SupervisionSnapshot | undefined,
  keys: PaneKeybindings["supervision"],
  refreshMs: number,
) {
  await ctx.ui.custom<undefined>((tui, theme, _keys, done) => {
    let snapshot: SupervisionSnapshot | undefined;
    let statusUnavailable = false;
    let offset = 0;
    let maximum = 0;
    const refresh = () => {
      try {
        snapshot = read();
        statusUnavailable = false;
      } catch {
        statusUnavailable = true;
      }
      tui.requestRender();
    };
    refresh();
    const timer = setInterval(refresh, refreshMs);
    timer.unref();
    const scroll = (delta: number) => {
      offset = Math.max(0, Math.min(maximum, offset + delta));
    };

    return {
      capturesViewportInput: true,
      invalidate() {},
      render(width) {
        const height = attachedPaneHeight(tui.terminal.rows) - 2;
        if (width < 8 || height < 2) {
          return [];
        }

        const inner = width - 4;
        const title =
          theme.bold("Supervision goal") +
          (snapshot === undefined ? "" : theme.fg("muted", ` · ${snapshot.state}`));
        const { header, body } =
          snapshot === undefined
            ? {
                header: [],
                body: wrapTextWithAnsi(
                  statusUnavailable ? "Status unavailable" : "No selected goal",
                  inner,
                ),
              }
            : supervisionRows(snapshot, inner, theme);
        if (snapshot !== undefined && statusUnavailable) {
          header.unshift(...wrapTextWithAnsi("Refresh failed · last observed", inner));
        }

        const list = [...header, ...(header.length > 0 && body.length > 0 ? [""] : []), ...body];
        // Pi may clip the editor dock when other widgets are visible. Each row must be able to reach its top.
        maximum = Math.max(0, list.length - 1);
        offset = Math.min(offset, maximum);
        const scrollKeys = paneKeyPair(keys.up, keys.down);
        const footer = [
          paneKeyHint(keys.close, "close"),
          maximum > 0 && scrollKeys !== "" ? `${scrollKeys} scroll` : "",
          paneKeyHint(keys.refresh, "refresh"),
        ]
          .filter(Boolean)
          .join(" · ");

        return framePaneRows({
          title,
          body: list.slice(offset, offset + height),
          footer: theme.fg("muted", truncateToWidth(footer, inner)),
          width,
          border: (line) => theme.fg("borderAccent", line),
        }).map((line) => paintPaneLine(theme, "userMessageBg", line));
      },
      handleMouse(event) {
        return paneMouse(event, scroll);
      },
      handleInput(input) {
        if (matchesPaneKey(input, keys.close)) {
          done(undefined);
        } else if (matchesPaneKey(input, keys.down)) {
          scroll(1);
        } else if (matchesPaneKey(input, keys.up)) {
          scroll(-1);
        } else if (matchesPaneKey(input, keys.refresh)) {
          refresh();
        }

        tui.requestRender();
      },
      dispose() {
        clearInterval(timer);
      },
    };
  });
}
