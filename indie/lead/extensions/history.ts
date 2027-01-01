import {
  matchesPaneKey,
  paneKeyHint,
  paneKeyPair,
  type PaneKeybindings,
} from "../../components/pane-keybindings.ts";
import { usesThemeBase } from "../../components/theme-identity.ts";
import {
  CustomEditor,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionUIContext,
  type Theme,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  Editor,
  getKeybindings,
  getSelectPageIndex,
  Input,
  matchesKey,
  parseColor,
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { join } from "node:path";
import { paintPaneLine, showAttachedWidget } from "../../components/floating-pane.ts";
import sageUI from "../../resources/sage-terminal-ui.json" with { type: "json" };
import { processFailure } from "../../process.ts";
import { promptMarkdown } from "../prompt-markdown.ts";
import { bindPromptPane } from "./prompt-pane.ts";
import {
  createPromptSearch,
  historyQueryLimit,
  recentPrompts,
  rememberPrompt,
  type PromptMatch,
} from "../../sessions/prompt-history.ts";

const searchKey = "ctrl+r";

type EditorFactory = NonNullable<ReturnType<ExtensionUIContext["getEditorComponent"]>>;

class HistoryEditor extends CustomEditor {
  private picker:
    | { view: Editor | undefined; input: (data: string) => void; dismiss: () => void }
    | undefined;

  constructor(
    tui: TUI,
    private readonly editorTheme: EditorTheme,
    private readonly keys: KeybindingsManager,
    load: () => string[],
    private readonly search: () => void,
  ) {
    super(tui, editorTheme, keys, { embedWorkingStatus: true });
    this.setHistorySource?.(load);
  }

  showHistorySelection(
    prompt: string | undefined,
    input: (data: string) => void,
    dismiss: () => void,
  ): void {
    const view = prompt === undefined ? undefined : this.createPreview(prompt);
    this.picker = { view, input, dismiss };
  }

  private createPreview(prompt: string): Editor {
    const view = new Editor(this.tui, this.editorTheme, { paddingX: this.getPaddingX() });
    view.borderColor = this.borderColor;
    view.borderLineColor = this.borderLineColor;
    view.setText(prompt);
    return view;
  }

  clearHistorySelection(): void {
    this.picker = undefined;
  }

  override get capturesViewportInput(): boolean {
    return this.picker !== undefined || super.capturesViewportInput;
  }

  get hideInactiveCursors(): boolean {
    return this.picker !== undefined;
  }

  override render(width: number): string[] {
    const view = this.picker?.view;
    if (view === undefined) {
      return super.render(width);
    }

    view.focused = this.focused;
    return view.render(width);
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.picker !== undefined) {
      if (event.type === "press" && event.button === "left") {
        this.picker.dismiss();
      }

      return { handled: true };
    }

    return super.handleMouse(event);
  }

  override handleInput(data: string): void {
    if (this.picker !== undefined) {
      this.picker.input(data);
      return;
    }

    const search =
      matchesKey(data, searchKey) &&
      !Object.values(this.keys.getUserBindings())
        .flat()
        .some((key) => key !== undefined && matchesKey(data, key));
    if (search) {
      if (this.onExtensionShortcut?.(data) !== true) {
        this.search();
      }

      return;
    }

    super.handleInput(data);
  }
}

const graphemes = new Intl.Segmenter();

function markedPrompt(
  match: PromptMatch,
  plain: (text: string) => string,
  mark: (text: string) => string,
  width: number,
): string {
  const positions = [...match.positions].sort((a, b) => a - b);
  if (positions.length === 0) {
    return truncateToWidth(plain(match.label), Math.max(1, width));
  }

  const visible = sliceByColumn(match.label, 0, Math.max(1, width), true);
  let text = "";
  let cursor = 0;
  let position = 0;
  let rune = 0;
  for (const { segment, index } of graphemes.segment(visible)) {
    const nextRune = rune + Array.from(segment).length;
    const matchPosition = positions[position];
    if (matchPosition === undefined) {
      break;
    }

    if (matchPosition < nextRune) {
      text += plain(visible.slice(cursor, index)) + mark(segment);
      cursor = index + segment.length;
      while ((positions[position] ?? Infinity) < nextRune) {
        position++;
      }
    }

    rune = nextRune;
  }
  return truncateToWidth(text + plain(match.label.slice(cursor)), Math.max(1, width));
}

function cleanQuery(query: string): string {
  return stripTerminalSequences(query).replace(/\p{Cc}/gu, " ");
}

function pickPrompt(
  ctx: ExtensionContext,
  prompts: string[],
  query: string,
  editor: HistoryEditor | undefined,
  configured: PaneKeybindings["history"],
): Promise<void> {
  const create = (tui: TUI, theme: Theme, done: (value: undefined) => void) => {
    const keys = getKeybindings();
    const otherSelectKeys = [
      ...keys.getKeys("tui.select.up"),
      ...keys.getKeys("tui.select.down"),
      ...keys.getKeys("tui.select.cancel"),
      ...keys.getKeys("tui.select.pageUp"),
      ...keys.getKeys("tui.select.pageDown"),
    ];
    const selectKeys = [...otherSelectKeys, ...keys.getKeys("tui.select.confirm")];
    const defaultConfirm = keys.getUserBindings()["tui.select.confirm"] === undefined;
    const scrollMayUseLineFeed =
      defaultConfirm && !otherSelectKeys.some((key) => matchesKey("\n", key));
    const controlInputs = [
      ...Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)),
      "\x7f",
    ];
    const selectorInputs = controlInputs.filter((data) =>
      selectKeys.some((key) => matchesKey(data, key)),
    );
    const available = (bindings: typeof configured.previous, scroll = false) =>
      bindings.filter(
        (key) =>
          !selectKeys.includes(key) &&
          !selectorInputs.some(
            (data) => !(scroll && scrollMayUseLineFeed && data === "\n") && matchesKey(data, key),
          ),
      );
    const bindings = {
      previous: available(configured.previous),
      next: available(configured.next),
      togglePreview: available(configured.togglePreview),
      scrollUp: available(configured.scrollUp, true),
      scrollDown: available(configured.scrollDown, true),
      panLeft: available(configured.panLeft),
      panRight: available(configured.panRight),
    };
    const input = new Input(
      editor === undefined ? { placeholder: "Fuzzy search prompts" } : { prompt: "" },
    );
    input.setValue(cleanQuery(query));
    const search = createPromptSearch(prompts);
    let matches: readonly PromptMatch[] = input.getValue().trim() === "" ? search.recent : [];
    let pending:
      | { controller: AbortController; moves: ((index: number) => number)[]; confirm: boolean }
      | undefined;
    let selected = 0;
    let previewOverride: boolean | undefined;
    let previewVisible = false;
    let offset = 0;
    let column = 0;
    let panStep = 1;
    let pageSize = 1;
    const matchRole = usesThemeBase(theme.name, "sage-midnight") ? sageUI.roles.match : undefined;
    const matchColor = matchRole === undefined ? undefined : parseColor(matchRole);
    let cachedPreview:
      | { prompt: string; lines: { text: string; width: number }[]; width: number }
      | undefined;
    const windowStart = (rows: number) =>
      Math.min(Math.max(0, selected - rows + 1), Math.max(0, matches.length - rows));
    const wrap = (index: number) =>
      matches.length === 0 ? 0 : ((index % matches.length) + matches.length) % matches.length;
    const select = (index: number) => {
      selected = wrap(index);
      offset = 0;
      column = 0;
      editor?.showHistorySelection(matches[selected]?.prompt, component.handleInput, () => {
        done(undefined);
      });
    };

    const move = (change: (index: number) => number) => {
      if (pending === undefined) {
        select(change(selected));
      } else if (!pending.confirm) {
        pending.moves.push(change);
      }
    };
    const confirm = () => {
      const match = matches[selected];
      if (match !== undefined) {
        ctx.ui.setEditorText(match.prompt);
        done(undefined);
      }
    };
    const refresh = (value: string) => {
      pending?.controller.abort();
      const query = value.trim();
      if (query === "" || query.length > historyQueryLimit) {
        pending = undefined;
        matches = query === "" ? search.recent : [];
        select(0);
        return;
      }

      pending = { controller: new AbortController(), moves: [], confirm: false };
      matches = [];
      select(0);
      const current = pending;
      const { signal } = current.controller;
      search
        .find(query, signal)
        .then((results) => {
          if (signal.aborted) {
            return;
          }

          pending = undefined;
          matches = results;
          select(current.moves.reduce((index, change) => wrap(change(index)), 0));
          if (current.confirm) {
            confirm();
          }

          tui.requestRender();
        })
        .catch((error: unknown) => {
          if (signal.aborted) {
            return;
          }

          done(undefined);
          ctx.ui.notify(
            `Could not search prompt history: ${processFailure(error).message}`,
            "warning",
          );
        });
    };

    const component = {
      get focused() {
        return input.focused;
      },
      set focused(value: boolean) {
        input.focused = value;
      },
      capturesViewportInput: true,
      hideInactiveCursors: true,
      invalidate() {
        input.invalidate();
        cachedPreview = undefined;
      },
      dispose() {
        pending?.controller.abort();
        editor?.clearHistorySelection();
      },
      render(width: number) {
        const limit = Math.max(1, Math.min(12, tui.terminal.rows - 6));
        const prompt = matches[selected]?.prompt;
        if (prompt !== undefined && cachedPreview?.prompt !== prompt) {
          const lines = prompt.split(/\r\n?|\n/u).map((line) => {
            const text = line.replace(/\t/gu, "    ");
            return { text, width: visibleWidth(text) };
          });
          cachedPreview = {
            prompt,
            lines,
            width: lines.reduce((maximum, line) => Math.max(maximum, line.width), 0),
          };
        }

        const details = prompt === undefined ? undefined : cachedPreview;
        previewVisible =
          limit >= 3 &&
          details !== undefined &&
          (previewOverride ?? (details.lines.length > 1 || details.width > width - 3));
        const previewHeight = previewVisible ? Math.max(2, Math.ceil(limit * 0.3)) : 0;
        const resultHeight = limit - previewHeight;
        pageSize = resultHeight;
        const start = windowStart(resultHeight);
        const rows = matches.slice(start, start + resultHeight).map((match, index) => {
          const current = start + index === selected;
          const text = (value: string) =>
            theme.style(value, { fg: current ? "userMessageText" : "text", bold: current });
          const mark = (value: string) =>
            matchColor === undefined
              ? theme.underline(text(value))
              : theme.style(value, { fg: matchColor, bold: current });
          const suffix = markedPrompt(match, text, mark, width - 3);

          return current
            ? paintPaneLine(
                theme,
                "selectedBg",
                truncateToWidth(`${theme.fg("accent", "→")} ${suffix}`, width, "", true),
              )
            : `  ${suffix}`;
        });
        if (rows.length === 0) {
          const message =
            input.getValue().trim().length > historyQueryLimit
              ? `Search up to ${String(historyQueryLimit)} characters`
              : pending === undefined
                ? "No matching prompts"
                : "Searching…";
          rows.push(theme.fg("muted", truncateToWidth(message, width)));
        }

        if (previewVisible && details !== undefined) {
          const bodyHeight = previewHeight - 1;
          const textWidth = Math.max(1, width - 2);
          offset = Math.max(0, Math.min(offset, details.lines.length - bodyHeight));
          column = Math.max(0, Math.min(column, details.width - textWidth));
          panStep = Math.max(1, Math.floor(textWidth / 2));
          const scroll = paneKeyPair(bindings.scrollUp, bindings.scrollDown);
          const pan = paneKeyPair(bindings.panLeft, bindings.panRight);
          const hints = [
            scroll === "" ? "" : `${scroll} scroll`,
            pan === "" ? "" : `${pan} pan`,
            paneKeyHint(bindings.togglePreview, "hide"),
          ].filter(Boolean);
          const heading = ` ${["Prompt preview", ...hints].join(" · ")} `;
          const border = (text: string) => theme.fg("borderMuted", text);
          rows.push(
            truncateToWidth(
              border("─") +
                theme.fg("muted", heading) +
                border("─".repeat(Math.max(0, width - visibleWidth(heading) - 1))),
              width,
              "",
            ),
          );
          for (const { text, width: lineWidth } of details.lines.slice(
            offset,
            offset + bodyHeight,
          )) {
            const lineColumn = Math.min(column, Math.max(0, lineWidth - textWidth));
            const left = lineColumn > 0 ? theme.fg("muted", "‹") : " ";
            const right = lineWidth > lineColumn + textWidth ? theme.fg("muted", "›") : "";
            rows.push(
              truncateToWidth(
                `${left}${truncateToWidth(sliceByColumn(text, lineColumn, textWidth, true), textWidth, "", true)}${right}`,
                width,
                "",
              ),
            );
          }
        }

        if (editor === undefined) {
          return [...input.render(width), ...rows];
        }

        if (input.getValue() === "") {
          return rows;
        }

        const prefix = theme.fg("muted", "/ ");
        const [filter = ""] = input.render(Math.max(1, width - visibleWidth(prefix)));
        return [truncateToWidth(prefix + theme.fg("text", filter), width), ...rows];
      },
      handleInput: (data: string) => {
        const pageIndex = getSelectPageIndex(keys, data, selected, matches.length, pageSize);
        const scrollDown = previewVisible && matchesPaneKey(data, bindings.scrollDown);
        const scrollUp = previewVisible && matchesPaneKey(data, bindings.scrollUp);
        const panRight = previewVisible && matchesPaneKey(data, bindings.panRight);
        const panLeft = previewVisible && matchesPaneKey(data, bindings.panLeft);
        // Legacy terminals send LF for Ctrl+J, which Pi also accepts as default Enter.
        const scrollWithDefaultEnter =
          (scrollDown || scrollUp) && data === "\n" && scrollMayUseLineFeed;
        if (keys.matches(data, "tui.select.cancel")) {
          done(undefined);
        } else if (!scrollWithDefaultEnter && keys.matches(data, "tui.select.confirm")) {
          if (pending === undefined) {
            confirm();
          } else {
            pending.confirm = true;
          }
        } else if (keys.matches(data, "tui.select.up")) {
          move((index) => index - 1);
        } else if (keys.matches(data, "tui.select.down")) {
          move((index) => index + 1);
        } else if (pageIndex !== undefined) {
          move((index) => getSelectPageIndex(keys, data, index, matches.length, pageSize) ?? index);
        } else if (matchesPaneKey(data, bindings.previous)) {
          move((index) => index - 1);
        } else if (matchesPaneKey(data, bindings.next)) {
          move((index) => index + 1);
        } else if (matchesPaneKey(data, bindings.togglePreview)) {
          previewOverride = !previewVisible;
        } else if (scrollDown || scrollUp) {
          offset += scrollDown ? 1 : -1;
        } else if (panRight || panLeft) {
          column += panRight ? panStep : -panStep;
        } else {
          const before = input.getValue();
          input.handleInput(data);
          const next = cleanQuery(input.getValue());
          if (next !== input.getValue()) {
            input.setValue(next);
          }

          if (next !== before) {
            refresh(next);
          }
        }

        tui.requestRender();
      },
    };
    select(0);
    if (input.getValue().trim() !== "") {
      refresh(input.getValue());
    }

    return component;
  };

  return showAttachedWidget(ctx.ui, "studio:prompt-history", undefined, create, {
    focus: editor === undefined,
  });
}

export function registerPromptEditor(
  pi: ExtensionAPI,
  bindings: PaneKeybindings["history"] | undefined,
): void {
  const path = join(getAgentDir(), "studio-prompt-history.sqlite");
  let factory: EditorFactory | undefined;
  let activeEditor: CustomEditor | undefined;
  let editPrompt: ReturnType<typeof bindPromptPane> | undefined;
  const enabled = (ctx: ExtensionContext) =>
    bindings !== undefined &&
    ctx.mode === "tui" &&
    ctx.sessionManager.getSessionFile() !== undefined;
  const report = (ctx: ExtensionContext, action: "read" | "save" | "open", error: unknown) => {
    ctx.ui.notify(
      `Could not ${action} prompt history: ${processFailure(error).message}`,
      "warning",
    );
  };
  const search = async (ctx: ExtensionContext, query: string) => {
    if (bindings === undefined || !enabled(ctx)) {
      ctx.ui.notify("Global prompt history requires a saved interactive session.", "info");
      return;
    }

    const prompts = recentPrompts(path);
    if (prompts.length === 0) {
      ctx.ui.notify("No saved prompts in global history yet.", "info");
      return;
    }

    const editor = ctx.ui.getEditorComponent() === factory ? activeEditor : undefined;
    await pickPrompt(
      ctx,
      prompts,
      query,
      editor instanceof HistoryEditor ? editor : undefined,
      bindings,
    );
  };

  if (bindings !== undefined) {
    pi.registerCommand("history", {
      description: "Fuzzy search prompts from all Studio projects",
      async handler(query, ctx) {
        try {
          await search(ctx, query);
        } catch (error) {
          report(ctx, "open", error);
        }
      },
    });
  }

  pi.registerCommand("edit-prompt", {
    description: "Open a Markdown draft in the external editor",
    async handler(args, ctx) {
      if (
        ctx.mode !== "tui" ||
        editPrompt === undefined ||
        ctx.ui.getEditorComponent() !== factory
      ) {
        ctx.ui.notify("Use the interactive Indie prompt to edit a draft.", "info");
        return;
      }

      await editPrompt(args);
    },
  });
  pi.on("session_shutdown", () => {
    activeEditor = undefined;
    editPrompt = undefined;
  });
  pi.on("session_start", (event, ctx) => {
    if (ctx.mode !== "tui") {
      return;
    }

    const editor = ctx.ui.getEditorComponent();
    if (editor !== undefined && editor !== factory) {
      return;
    }

    factory = (tui, theme, keys) => {
      const styled = { ...theme, styleText: promptMarkdown(ctx.ui.theme) };
      const prompt = enabled(ctx)
        ? new HistoryEditor(
            tui,
            styled,
            keys,
            () => {
              try {
                return recentPrompts(path);
              } catch (error) {
                report(ctx, "read", error);
                return [];
              }
            },
            () => {
              search(ctx, "").catch((error: unknown) => {
                report(ctx, "open", error);
              });
            },
          )
        : new CustomEditor(tui, styled, keys, { embedWorkingStatus: true });
      // Pi populates arrow history after startup, but renders before binding the replacement editor on session changes.
      if (event.reason !== "startup") {
        for (const entry of ctx.sessionManager.buildContextEntries()) {
          if (entry.type !== "message" || entry.message.role !== "user") {
            continue;
          }

          const { content } = entry.message;
          prompt.addToHistory(
            typeof content === "string"
              ? content
              : content
                  .filter((part) => part.type === "text")
                  .map((part) => part.text)
                  .join(""),
          );
        }
      }

      activeEditor = prompt;
      return prompt;
    };
    ctx.ui.setEditorComponent(factory);
    // Pi installs its action handlers after the editor factory returns.
    const prompt = activeEditor;
    if (prompt !== undefined) {
      editPrompt = bindPromptPane(
        ctx,
        prompt,
        () => activeEditor === prompt && ctx.ui.getEditorComponent() === factory,
      );
    }
  });
  pi.on("input", (event, ctx) => {
    if (event.source !== "interactive" || !enabled(ctx)) {
      return;
    }

    try {
      rememberPrompt(path, event.text);
    } catch (error) {
      report(ctx, "save", error);
    }
  });
}
