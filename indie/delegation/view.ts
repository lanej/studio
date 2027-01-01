import {
  AssistantMessageComponent,
  UserMessageComponent,
  getSelectListTheme,
  CustomEditor,
  ToolExecutionComponent,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  defineTool,
  type Theme,
  type KeybindingsManager,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { z } from "zod";
import { paneMouse } from "../components/floating-pane.ts";
import { FooterStatus } from "../components/status.ts";
import { footerDirectory, renderSessionFooter } from "../lead/footer.ts";
import { readRenderers } from "../model-tools/read-renderer.ts";
import { matchesPaneKey, type PaneKeybindings } from "../components/pane-keybindings.ts";
import {
  inline,
  plain,
  type Activity,
  type SnapshotCall,
  type DelegateActivity,
} from "./activity.ts";
import { AgentRole, ReasoningLevel } from "../config.ts";
import { State } from "./contracts.ts";
import { promptMarkdown } from "../lead/prompt-markdown.ts";
import { idleLabels } from "../sessions/idle-status.ts";
import { specialistName } from "./specialists.ts";

export function agentLabel(role: unknown): string {
  if (role === AgentRole.Explorer) {
    return "Explorer";
  }

  if (role === AgentRole.Reviewer) {
    return "Reviewer";
  }

  return "Agent";
}

export function stateLabel(theme: Theme, state: State | "running"): string {
  if (state === State.Complete) {
    return theme.fg("success", "✓ complete");
  }

  if (state === State.Failed) {
    return theme.fg("error", "× failed");
  }

  if (state === State.Cancelled || state === State.Uncertain) {
    return theme.fg("warning", "○ " + state);
  }

  return theme.fg("accent", "● " + state);
}

// Only Pi's renderers cross this boundary. The specialist still executes the
// four read-only snapshot tools in its own session.
function snapshotCard(call: SnapshotCall, tui: TUI, cwd: string) {
  let renderer: ToolRenderers | undefined;
  let args: object = call.args;
  switch (call.name) {
    case "read":
      renderer = readRenderers(defineTool(createReadToolDefinition(cwd)));
      break;
    case "ls":
      renderer = defineTool(createLsToolDefinition(cwd));
      break;
    case "find":
      renderer = defineTool(createFindToolDefinition(cwd));
      args = { pattern: call.args.query };
      break;
    case "grep":
      renderer = defineTool(createGrepToolDefinition(cwd));
      args = { pattern: call.args.query, path: call.args.path, literal: true };
      break;
    default:
      break;
  }
  const card = new ToolExecutionComponent(
    call.name,
    call.id,
    args,
    { showImages: false },
    renderer,
    tui,
    cwd,
  );
  card.setArgsComplete();
  card.markExecutionStarted();
  if (call.result) {
    card.updateResult({
      content: [{ type: "text", text: call.result.text }],
      isError: call.result.isError,
    });
  }

  return card;
}

function transcript(tui: TUI, theme: Theme) {
  const briefs = new WeakMap<DelegateActivity, UserMessageComponent>();
  const cache = new WeakMap<
    Activity,
    { revision: unknown; component: Component; expanded: boolean }
  >();

  return (agent: DelegateActivity, width: number, expanded: boolean) => {
    const first = briefs.get(agent) ?? new UserMessageComponent(plain(agent.brief));
    briefs.set(agent, first);
    const lines = [...first.render(width)];
    for (const entry of agent.entries) {
      const revision = entry.assistant ?? entry.tool?.result ?? entry.text;
      const stored = cache.get(entry);
      let component: Component;
      if (stored && stored.revision === revision) {
        component = stored.component;
        if (component instanceof ToolExecutionComponent && stored.expanded !== expanded) {
          component.setExpanded(expanded);
        }

        stored.expanded = expanded;
      } else {
        if (entry.assistant) {
          component = new AssistantMessageComponent(entry.assistant, true);
        } else if (entry.tool) {
          component = snapshotCard(
            entry.tool,
            tui,
            agent.attempt.worktree?.path ?? agent.attempt.repository,
          );
        } else if (entry.kind === "user") {
          component = new UserMessageComponent(plain(entry.text));
        } else {
          component = new Text(
            theme.fg(entry.kind === "error" ? "error" : "text", plain(entry.text)),
            1,
            0,
          );
        }

        if (component instanceof ToolExecutionComponent && expanded) {
          component.setExpanded(true);
        }

        cache.set(entry, { revision, component, expanded });
      }

      if (entry.kind === "user" || entry.kind === "error") {
        lines.push("");
      }

      for (const line of component.render(width)) {
        lines.push(line);
      }
    }
    return lines;
  };
}

function sessionStatus(
  agents: readonly DelegateActivity[],
  selected: DelegateActivity,
  width: number,
  theme: Theme,
) {
  const { model, source, role, reasoning, repository, idle } = selected.attempt;
  const running = selected.ended === undefined;
  const count = agents.filter((agent) => agent.ended === undefined).length;
  const statuses = new Map<string, string>();
  if (count > 0) {
    statuses.set(FooterStatus.Agents, String(count));
  }

  const status = running ? { trimmed: idle?.trimmed, compacted: idle?.compacted } : idle;
  let activity = "";
  if (running) {
    activity = "● " + inline(selected.activity);
  } else if (selected.state !== State.Complete) {
    activity = stateLabel(theme, selected.state);
  }

  return renderSessionFooter(width, theme, {
    directory: footerDirectory(repository).label,
    git: { linked: true },
    branch: source.slice(0, 8),
    statuses,
    model: model.slice(model.indexOf("/") + 1),
    reasoning,
    hasReasoning: reasoning !== "off",
    percent: selected.attempt.contextPercent ?? 0,
    labels: status ? idleLabels(status, true) : [],
    totals: selected.totals,
    specialist: { name: specialistName(selected.attempt), role: agentLabel(role), activity },
  });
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
  bindings: KeybindingsManager,
  expanded: boolean,
  actions: Actions,
): Component & { focused: boolean; dispose(): void } {
  let selected = initial;
  actions.select(initial);
  let offset: number | undefined;
  let maximum = 0;
  let page = 1;
  let focused = false;
  let editorTop = 0;
  let renderTranscript = transcript(tui, theme);
  const editors = new Map<DelegateActivity, CustomEditor>();
  const inputFor = (agent: DelegateActivity) => {
    const existing = editors.get(agent);
    if (existing) {
      return existing;
    }

    const level = z.enum(ReasoningLevel).catch(ReasoningLevel.Off).parse(agent.attempt.reasoning);
    const editor = new CustomEditor(
      tui,
      {
        borderColor: theme.getThinkingBorderColor(level),
        ...(level === ReasoningLevel.Off
          ? { borderLineColor: (line: string) => theme.fg("frameIdleBorder", line) }
          : {}),
        selectList: getSelectListTheme(),
        styleText: promptMarkdown(theme),
      },
      bindings,
      { paddingX: 1, embedWorkingStatus: true },
    );
    editor.onAction("app.tools.expand", () => {
      expanded = !expanded;
    });
    editor.onAction("app.message.dequeue", () => {
      if (agent.queued === undefined) {
        return;
      }

      editor.setText([agent.queued, agent.draft].filter(Boolean).join("\n\n"));
      agent.queued = undefined;
    });
    editor.addToHistory(agent.brief);
    for (const entry of agent.entries) {
      if (entry.kind === "user") {
        editor.addToHistory(entry.text);
      }
    }
    editor.setText(agent.draft);
    editor.onChange = () => {
      agent.draft = editor.getExpandedText();
    };
    editor.onSubmit = (message) => {
      if (message === "") {
        return;
      }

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
      renderTranscript = transcript(tui, theme);
      for (const input of editors.values()) {
        input.invalidate();
      }
    },
    render(width) {
      const height = tui.terminal.rows;
      if (width < 6 || height < 7) {
        return [truncateToWidth("Resize to chat", width)];
      }

      const rows = renderTranscript(selected, width, expanded);
      const line = (value: string) => truncateToWidth(value, width, "…", true);
      if (editor.getExpandedText() !== selected.draft) {
        editor.setText(selected.draft);
      }

      editor.disableSubmit = selected.queued !== undefined || selected.opening;
      const input = editor.render(width);
      const footer = sessionStatus(agents, selected, width, theme);
      const pending: string[] = [];
      if (selected.queued !== undefined) {
        pending.push(line(theme.fg("dim", " Follow-up: " + inline(selected.queued))));
      } else if (selected.opening) {
        pending.push(line(theme.fg("muted", " Opening saved session…")));
      } else if (selected.notice !== "") {
        pending.push(line(theme.fg("warning", " " + inline(selected.notice))));
      }

      editorTop = height - footer.length - input.length;
      page = Math.max(1, editorTop - pending.length - 1);
      maximum = Math.max(0, rows.length - page);
      const start = Math.min(offset ?? maximum, maximum);
      const body = rows.slice(start, start + page).map(line);
      const padding = Array<string>(page - body.length).fill(line(""));
      return [...padding, ...body, line(""), ...pending, ...input, ...footer].slice(-height);
    },
    handleInput(input) {
      const match = (action: keyof typeof keys) => matchesPaneKey(input, keys[action]);
      // Existing configurations may include printable j/k or cursor aliases from the inspector.
      const editing = editor.getText() !== "" || /^[ -~]$/u.test(input);
      if (match("close")) {
        actions.exit();
        return;
      }

      const change =
        !/^[ -~]$/u.test(input) && (!editing || !matchesPaneKey(input, ["left", "right"]));
      if (change && (match("next") || match("previous"))) {
        const next = agents.indexOf(selected) + (match("next") ? 1 : -1);
        selected = agents[(next + agents.length) % agents.length] ?? selected;
        editor.focused = false;
        editor = inputFor(selected);
        editor.focused = focused;
        actions.select(selected);
        offset = undefined;
      } else if (!editing && match("up")) {
        scroll(-1);
      } else if (!editing && match("down")) {
        scroll(1);
      } else if (match("pageUp")) {
        scroll(-page);
      } else if (match("pageDown")) {
        scroll(page);
      } else if (!editing && match("first")) {
        offset = 0;
      } else if (!editing && match("last")) {
        offset = undefined;
      } else {
        editor.handleInput(input);
      }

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
