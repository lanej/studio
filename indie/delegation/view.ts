import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, Text, truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { attachedPaneHeight, framePaneRows, paneMouse } from "../components/floating-pane.ts";
import { matchesPaneKey, paneKeyHint, paneKeyPair, type PaneKeybindings } from "../components/pane-keybindings.ts";
import { inline, plain, type DelegateActivity } from "./activity.ts";
import { State } from "./contracts.ts";

export function stateLabel(theme: Theme, state: State | "running"): string {
  if (state === State.Complete) return theme.fg("success", "✓ complete");
  if (state === State.Failed) return theme.fg("error", "× failed");
  if (state === State.Cancelled || state === State.Uncertain) return theme.fg("warning", "○ " + state);
  return theme.fg("accent", "● " + state);
}

function describe(agent: DelegateActivity, theme: Theme, width: number, showBrief = true) {
  const { role, id } = agent.attempt;
  const seconds = Math.floor(((agent.ended ?? Date.now()) - agent.started) / 1000);
  const elapsed =
    seconds < 60 ? `${String(seconds)}s` : `${String(Math.floor(seconds / 60))}m ${String(seconds % 60)}s`;
  const title = theme.bold(role) + (width >= 46 ? theme.fg("muted", " " + id.slice(0, 8)) : "");
  const assignment = inline(agent.brief);
  const activity = agent.activity === "" ? assignment : agent.activity;
  const brief = showBrief && width >= 78 && activity !== assignment ? theme.fg("muted", "  ·  " + assignment) : "";
  return truncateToWidth(
    [title, stateLabel(theme, agent.state), theme.fg("muted", elapsed), activity + brief].join("  "),
    width,
  );
}

export function statusRows(agents: readonly DelegateActivity[], theme: Theme, width: number, shortcut: string) {
  if (width < 2) return [];
  const active = agents.filter((agent) => agent.ended === undefined);
  if (active.length === 0) return [];
  const heading =
    theme.fg("accent", theme.bold(` Sub-agents  ·  ${String(active.length)} active`)) +
    theme.fg("muted", "  /agents" + (shortcut === "" ? "" : "  ·  " + shortcut));
  return [
    truncateToWidth(heading, width),
    ...active.map((agent) => truncateToWidth(" " + describe(agent, theme, width - 1), width)),
  ];
}

function transcript(agent: DelegateActivity, theme: Theme, width: number): string[] {
  const lines = [...new Text(plain(agent.brief), 0, 0).render(width)];
  for (const entry of agent.entries) {
    const content = plain(entry.text);
    if (entry.kind === "message") {
      lines.push("", ...new Markdown(content, 0, 0, getMarkdownTheme()).render(width));
    } else if (entry.kind === "call") {
      lines.push("", ...new Text(theme.fg("accent", "› " + content), 0, 0).render(width));
    } else {
      lines.push(...new Text(theme.fg(entry.kind === "error" ? "error" : "muted", content), 0, 0).render(width));
    }
  }
  return lines;
}

export function inspector(
  agents: readonly DelegateActivity[],
  initial: DelegateActivity,
  tui: TUI,
  theme: Theme,
  keys: PaneKeybindings["agents"],
  close: () => void,
): Component {
  let selected = initial;
  let offset: number | undefined;
  let maximum = 0;
  let page = 1;
  const scroll = (delta: number) => {
    const next = Math.max(0, (offset ?? maximum) + delta);
    offset = next >= maximum ? undefined : next;
    tui.requestRender();
  };
  return {
    invalidate() {},
    render(width) {
      const inner = Math.max(1, width - 4);
      const index = Math.max(0, agents.indexOf(selected));
      const roster = [describe(selected, theme, inner, false)];
      const { source, model, reasoning } = selected.attempt;
      const calls = selected.calls === 1 ? "1 tool call" : `${String(selected.calls)} tool calls`;
      const metadata = inner < 55 ? [source.slice(0, 8), calls] : [source.slice(0, 8), inline(model), reasoning, calls];
      roster.push(theme.fg("muted", metadata.join("  ·  ")));
      roster.push(theme.fg("border", "─".repeat(inner)));
      const rows = transcript(selected, theme, inner);
      page = Math.max(1, attachedPaneHeight(tui.terminal.rows) - 2 - roster.length);
      maximum = Math.max(0, rows.length - page);
      const start = Math.min(offset ?? maximum, maximum);
      const hints = [
        paneKeyHint(keys.close, "lead"),
        paneKeyHint(keys.next, "switch"),
        keys.up.length + keys.down.length > 0 ? paneKeyPair(keys.up, keys.down) + " scroll" : "",
        width >= 55 ? paneKeyHint(keys.last, "follow") : "",
      ];
      return framePaneRows({
        title:
          theme.fg("accent", `Agents  ${String(index + 1)}/${String(agents.length)}`) +
          theme.fg("muted", "  ·  read only"),
        body: [...roster, ...rows.slice(start, start + page)],
        footer: theme.fg("muted", hints.filter(Boolean).join("   ")),
        border: (line) => theme.fg("borderAccent", line),
        width,
      });
    },
    handleInput(input) {
      const match = (action: keyof typeof keys) => matchesPaneKey(input, keys[action]);
      if (match("close")) {
        close();
        return;
      }
      if (match("next") || match("previous")) {
        const next = agents.indexOf(selected) + (match("next") ? 1 : -1);
        selected = agents[(next + agents.length) % agents.length] ?? selected;
        offset = undefined;
      } else if (match("up")) scroll(-1);
      else if (match("down")) scroll(1);
      else if (match("pageUp")) scroll(-page);
      else if (match("pageDown")) scroll(page);
      else if (match("first")) offset = 0;
      else if (match("last")) offset = undefined;
      tui.requestRender();
    },
    handleMouse(event) {
      return paneMouse(event, scroll);
    },
  };
}
