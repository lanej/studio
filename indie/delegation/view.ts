import { getMarkdownTheme, getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Editor,
  getKeybindings,
  Markdown,
  Text,
  truncateToWidth,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import { paintPaneLine, paneMouse } from "../components/floating-pane.ts";
import { matchesPaneKey, paneKeyHint, type PaneKeybindings } from "../components/pane-keybindings.ts";
import { inline, plain, type DelegateActivity } from "./activity.ts";
import { AgentRole } from "../config.ts";
import { State } from "./contracts.ts";
import { promptMarkdown } from "../lead/prompt-markdown.ts";
import { idleLabels } from "../sessions/idle-status.ts";
import { specialistName } from "./specialists.ts";

export function agentLabel(role: unknown): string {
  if (role === AgentRole.Explorer) return "Explorer";
  if (role === AgentRole.Reviewer) return "Reviewer";
  return "Agent";
}

export function stateLabel(theme: Theme, state: State | "running"): string {
  if (state === State.Complete) return theme.fg("success", "✓ complete");
  if (state === State.Failed) return theme.fg("error", "× failed");
  if (state === State.Cancelled || state === State.Uncertain) return theme.fg("warning", "○ " + state);
  return theme.fg("accent", "● " + state);
}

function transcript(agent: DelegateActivity, theme: Theme, width: number): string[] {
  const name = specialistName(agent.attempt);
  const lines: string[] = [];
  const label = (value: string) => theme.fg("accent", theme.bold(value));
  const text = (value: string) => new Text(value, 1, 0).render(width);
  lines.push(...text(label("Assignment")), ...text(plain(agent.brief)));
  for (const entry of agent.entries) {
    const content = plain(entry.text);
    if (entry.kind === "message") {
      lines.push("", ...text(label(name)), ...new Markdown(content, 1, 0, getMarkdownTheme()).render(width));
    } else if (entry.kind === "user") {
      lines.push("", ...text(theme.fg("syntaxType", theme.bold("You"))), ...text(content));
    } else if (entry.kind === "call") {
      lines.push("", ...text(theme.fg("accent", "› " + content)));
    } else {
      lines.push(...text(theme.fg(entry.kind === "error" ? "error" : "muted", content)));
    }
  }
  return lines;
}

interface Actions {
  exit(): void;
  select(agent: DelegateActivity): void;
  send(agent: DelegateActivity, message: string): void;
  dispose(): void;
}

// Render over the lead rather than switching the host's session manager. The lead
// retains its editor, tools and background work. Each specialist owns its draft.
export function conversation(
  agents: readonly DelegateActivity[],
  initial: DelegateActivity,
  tui: TUI,
  theme: Theme,
  keys: PaneKeybindings["agents"],
  actions: Actions,
): Component & { focused: boolean; dispose(): void } {
  let selected = initial;
  actions.select(initial);
  let offset: number | undefined;
  let maximum = 0;
  let page = 1;
  let focused = false;
  let editorTop = 0;
  const editors = new Map<DelegateActivity, Editor>();
  const inputFor = (agent: DelegateActivity) => {
    const existing = editors.get(agent);
    if (existing) return existing;
    const editor = new Editor(
      tui,
      {
        borderColor: (line) => theme.fg("borderAccent", line),
        selectList: getSelectListTheme(),
        styleText: promptMarkdown(theme),
      },
      { paddingX: 1 },
    );
    editor.setText(agent.draft);
    editor.onChange = () => {
      agent.draft = editor.getExpandedText();
    };
    editor.onSubmit = (message) => {
      if (message === "") return;
      offset = undefined;
      editor.addToHistory(message);
      actions.send(agent, message);
      tui.requestRender();
    };
    editors.set(agent, editor);
    return editor;
  };
  let editor = inputFor(initial);
  const scroll = (delta: number) => {
    const next = Math.max(0, (offset ?? maximum) + delta);
    offset = next >= maximum ? undefined : next;
    tui.requestRender();
  };
  return {
    capturesViewportInput: true,
    hideInactiveCursors: true,
    get focused() {
      return focused;
    },
    set focused(value: boolean) {
      focused = editor.focused = value;
    },
    dispose() {
      actions.dispose();
    },
    invalidate() {
      editor.invalidate();
    },
    render(width) {
      const height = tui.terminal.rows;
      if (width < 6 || height < 7) return [truncateToWidth("Resize to chat", width)];
      const { role, source, model } = selected.attempt;
      const name = specialistName(selected.attempt);
      const running = selected.ended === undefined;
      const state = selected.state === State.Complete ? theme.fg("muted", "○ idle") : stateLabel(theme, selected.state);
      const header =
        theme.fg("accent", " ✦ Lead  /  ") +
        theme.bold(name) +
        theme.fg("muted", "  " + agentLabel(role)) +
        "  " +
        state;
      const metadata = width < 68 ? "" : theme.fg("muted", "   ·   " + inline(model));
      const count = agents.filter((item) => item.ended === undefined).length;
      const elapsed = String(Math.floor((Date.now() - selected.started) / 1000)) + "s";
      const activity = running ? elapsed + "  " + inline(selected.activity) : "Snapshot " + source.slice(0, 8);
      const other = agents
        .filter((item) => item !== selected)
        .map((item) => (item.ended === undefined ? "● " : "○ ") + specialistName(item.attempt))
        .join("   ");
      const scope = theme.fg("muted", " " + activity + (other !== "" ? "    ·    " + other : ""));
      const line = (value: string) => truncateToWidth(value, width, "…", true);
      const raised = (value: string) => paintPaneLine(theme, "userMessageBg", line(value));
      const top = [
        raised(header + metadata + (count > 0 ? theme.fg("accent", "   ✧ " + String(count)) : "")),
        line(scope),
        "",
      ];
      const rows = transcript(selected, theme, width);
      const submit = getKeybindings().getKeys("tui.input.submit");
      const hints = [
        paneKeyHint(keys.close, "lead"),
        paneKeyHint(keys.next, "switch"),
        paneKeyHint(submit, running ? "queue" : "send"),
      ];
      if (width >= 84) hints.push(paneKeyHint(getKeybindings().getKeys("tui.input.newLine"), "newline"));
      if (width >= 65) hints.push(paneKeyHint(keys.pageUp, "scroll"));
      if (editor.getExpandedText() !== selected.draft) editor.setText(selected.draft);
      editor.disableSubmit = selected.queued !== undefined || selected.opening;
      const input = editor.render(width);
      const bottom = [raised(theme.fg("muted", " " + hints.filter(Boolean).join("   ")))];
      const status = selected.attempt.idle;
      if (status) {
        const labels = idleLabels(running ? { trimmed: status.trimmed, compacted: status.compacted } : status, true);
        for (const label of labels.reverse()) bottom.unshift(line(theme.fg("syntaxType", " " + label)));
      }
      if (selected.queued !== undefined)
        bottom.unshift(line(theme.fg("accent", " Queued · " + inline(selected.queued))));
      else if (selected.opening) bottom.unshift(line(theme.fg("muted", " Opening saved session…")));
      else if (selected.notice !== "") bottom.unshift(line(theme.fg("warning", " " + inline(selected.notice))));
      else if (offset !== undefined) bottom.unshift(line(theme.fg("muted", " " + paneKeyHint(keys.last, "follow"))));
      editorTop = height - bottom.length - input.length;
      page = Math.max(1, editorTop - top.length);
      maximum = Math.max(0, rows.length - page);
      const start = Math.min(offset ?? maximum, maximum);
      const body = Array.from({ length: page }, (_, i) => line(rows[start + i] ?? ""));
      return [...top, ...body, ...input, ...bottom].slice(-height);
    },
    handleInput(input) {
      const match = (action: keyof typeof keys) => matchesPaneKey(input, keys[action]);
      // Existing configurations may include printable j/k or cursor aliases from the inspector.
      const editing = editor.getText() !== "" || /^[ -~]$/u.test(input);
      if (match("close")) {
        actions.exit();
        return;
      }
      const change = !/^[ -~]$/u.test(input) && (!editing || !matchesPaneKey(input, ["left", "right"]));
      if (change && (match("next") || match("previous"))) {
        const next = agents.indexOf(selected) + (match("next") ? 1 : -1);
        selected = agents[(next + agents.length) % agents.length] ?? selected;
        editor.focused = false;
        editor = inputFor(selected);
        editor.focused = focused;
        actions.select(selected);
        offset = undefined;
      } else if (!editing && match("up")) scroll(-1);
      else if (!editing && match("down")) scroll(1);
      else if (match("pageUp")) scroll(-page);
      else if (match("pageDown")) scroll(page);
      else if (!editing && match("first")) offset = 0;
      else if (!editing && match("last")) offset = undefined;
      else editor.handleInput(input);
      tui.requestRender();
    },
    handleMouse(event) {
      if (event.y >= editorTop && event.type !== "wheel") {
        return editor.handleMouse({ ...event, y: event.y - editorTop });
      }
      return paneMouse(event, scroll);
    },
  };
}
