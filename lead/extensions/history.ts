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
  truncateToWidth,
  visibleWidth,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { join } from "node:path";
import { paintPaneLine, showAttachedWidget } from "../../components/floating-pane.ts";
import nordUI from "../../resources/colors.json" with { type: "json" };
import sageUI from "../../resources/sage-terminal-ui.json" with { type: "json" };
import { processFailure } from "../../process.ts";
import {
  historyQueryLimit,
  matchPrompts,
  recentPrompts,
  rememberPrompt,
  type PromptMatch,
} from "../../sessions/prompt-history.ts";

const searchKey = "ctrl+r";
type EditorFactory = NonNullable<ReturnType<ExtensionUIContext["getEditorComponent"]>>;
const previousKey = "tui.editor.historyPrevious";
const nextKey = "tui.editor.historyNext";

class HistoryEditor extends CustomEditor {
  private browsing: { prompts: string[]; index: number; draft: string } | undefined;
  private picker: { view: Editor | undefined; input: (data: string) => void; dismiss: () => void } | undefined;

  constructor(
    tui: TUI,
    private readonly editorTheme: EditorTheme,
    private readonly keys: KeybindingsManager,
    private readonly load: () => string[],
    private readonly search: () => void,
  ) {
    super(tui, editorTheme, keys, { embedWorkingStatus: true });
  }

  override setText(text: string): void {
    this.browsing = undefined;
    super.setText(text);
  }

  showHistorySelection(prompt: string | undefined, input: (data: string) => void, dismiss: () => void): void {
    let view: Editor | undefined;
    if (prompt !== undefined) {
      view = new Editor(this.tui, this.editorTheme, { paddingX: this.getPaddingX() });
      view.borderColor = this.borderColor;
      view.borderLineColor = this.borderLineColor;
      view.setText(prompt);
    }
    this.picker = { view, input, dismiss };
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
    if (view === undefined) return super.render(width);
    view.focused = this.focused;
    return view.render(width);
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.picker !== undefined) {
      if (event.type === "press" && event.button === "left") this.picker.dismiss();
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
    const previous = this.keys.matches(data, previousKey);
    const next = this.keys.matches(data, nextKey);
    if ((search || previous || next) && this.onExtensionShortcut?.(data) === true) return;
    if (search) {
      this.search();
      return;
    }
    if ((previous || next) && this.recall(previous)) return;

    const before = this.browsing === undefined ? undefined : this.getText();
    super.handleInput(data);
    if (before !== undefined && this.getText() !== before) this.browsing = undefined;
  }

  private recall(previous: boolean): boolean {
    if (!this.browsing) {
      if (!previous) return false;
      const prompts = this.load();
      if (prompts.length === 0) return false;
      this.browsing = { prompts, index: -1, draft: this.getExpandedText() };
    }

    const browsing = this.browsing;
    const index = browsing.index + (previous ? 1 : -1);
    if (index === -1) {
      super.setText(browsing.draft);
      this.browsing = undefined;
    } else {
      const prompt = browsing.prompts[index];
      if (prompt !== undefined) {
        browsing.index = index;
        super.setText(prompt);
      }
    }
    return true;
  }
}

function markedPrompt(
  match: PromptMatch,
  plain: (text: string) => string,
  mark: (text: string) => string,
  width: number,
): string {
  const positions = [...new Set(match.positions)].sort((a, b) => a - b);
  let text = "";
  let cursor = 0;
  while (positions.length > 0) {
    const start = positions.shift();
    if (start === undefined) break;
    let end = start + 1;
    while (positions[0] === end) {
      positions.shift();
      end++;
    }
    text += plain(match.label.slice(cursor, start)) + mark(match.label.slice(start, end));
    cursor = end;
  }
  return truncateToWidth(text + plain(match.label.slice(cursor)), Math.max(1, width));
}

function pickPrompt(
  ctx: ExtensionContext,
  prompts: string[],
  query: string,
  editor: HistoryEditor | undefined,
): Promise<void> {
  const create = (tui: TUI, theme: Theme, done: (value: undefined) => void) => {
    const keys = getKeybindings();
    const input = new Input(editor === undefined ? { placeholder: "Fuzzy search prompts" } : { prompt: "" });
    input.setValue(query);
    const candidates = prompts.map((prompt) => ({ prompt, label: prompt.replace(/\s+/gu, " "), positions: [] }));
    let matches = matchPrompts(candidates, query);
    let selected = 0;
    let previewOverride: boolean | undefined;
    let previewVisible = false;
    let offset = 0;
    let column = 0;
    let panStep = 1;
    let pageSize = 1;
    const matchRole =
      theme.name === "sage-midnight" ? sageUI.roles.match : theme.name === "dotfiles" ? nordUI.roles.match : undefined;
    const matchColor = matchRole === undefined ? undefined : parseColor(matchRole);
    let cachedPreview: { prompt: string; lines: { text: string; width: number }[]; width: number } | undefined;
    const windowStart = (rows: number) =>
      Math.min(Math.max(0, selected - rows + 1), Math.max(0, matches.length - rows));
    const select = (index: number) => {
      selected = matches.length === 0 ? 0 : (index + matches.length) % matches.length;
      offset = 0;
      column = 0;
      editor?.showHistorySelection(matches[selected]?.prompt, component.handleInput, () => {
        done(undefined);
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
          cachedPreview = { prompt, lines, width: lines.reduce((maximum, line) => Math.max(maximum, line.width), 0) };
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
              : "No matching prompts";
          rows.push(theme.fg("muted", truncateToWidth(message, width)));
        }

        if (previewVisible && details !== undefined) {
          const bodyHeight = previewHeight - 1;
          const textWidth = Math.max(1, width - 2);
          offset = Math.max(0, Math.min(offset, details.lines.length - bodyHeight));
          column = Math.max(0, Math.min(column, details.width - textWidth));
          panStep = Math.max(1, Math.floor(textWidth / 2));
          const heading = " Prompt preview ";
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
          for (const { text, width: lineWidth } of details.lines.slice(offset, offset + bodyHeight)) {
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

        const title = theme.fg("accent", "Prompt history");
        if (editor === undefined) return [truncateToWidth(title, width), ...input.render(width), ...rows];
        if (input.getValue() === "") return [truncateToWidth(title, width), ...rows];
        const prefix = `${title}  ${theme.fg("muted", "/")} `;
        const [filter = ""] = input.render(Math.max(1, width - visibleWidth(prefix)));
        return [truncateToWidth(prefix + theme.fg("text", filter), width), ...rows];
      },
      handleInput: (data: string) => {
        const pageIndex = getSelectPageIndex(keys, data, selected, matches.length, pageSize);
        const previewScroll = previewVisible && (matchesKey(data, "ctrl+j") || matchesKey(data, "ctrl+k"));
        // Legacy terminals send LF for Ctrl+J, which Pi also accepts as default Enter.
        const scrollWithDefaultEnter =
          previewScroll && data === "\n" && keys.getUserBindings()["tui.select.confirm"] === undefined;
        if (keys.matches(data, "tui.select.cancel")) {
          done(undefined);
        } else if (!scrollWithDefaultEnter && keys.matches(data, "tui.select.confirm")) {
          const match = matches[selected];
          if (match !== undefined) {
            ctx.ui.setEditorText(match.prompt);
            done(undefined);
          }
        } else if (matchesKey(data, "ctrl+p") || keys.matches(data, "tui.select.up")) {
          select(selected - 1);
        } else if (matchesKey(data, "ctrl+n") || keys.matches(data, "tui.select.down")) {
          select(selected + 1);
        } else if (pageIndex !== undefined) {
          select(pageIndex);
        } else if (matchesKey(data, "ctrl+/") || matchesKey(data, "ctrl+_")) {
          previewOverride = !previewVisible;
        } else if (previewScroll) {
          offset += matchesKey(data, "ctrl+j") ? 1 : -1;
        } else if (previewVisible && (matchesKey(data, "alt+left") || matchesKey(data, "alt+right"))) {
          column += matchesKey(data, "alt+right") ? panStep : -panStep;
        } else {
          const before = input.getValue();
          input.handleInput(data);
          if (input.getValue() !== before) {
            matches = matchPrompts(candidates, input.getValue());
            select(0);
          }
        }
        tui.requestRender();
      },
    };
    select(0);
    return component;
  };
  return showAttachedWidget(ctx.ui, "studio:prompt-history", undefined, create, { focus: editor === undefined });
}

export function registerPromptHistory(pi: ExtensionAPI): void {
  const path = join(getAgentDir(), "studio-prompt-history.sqlite");
  let factory: EditorFactory | undefined;
  let activeEditor: HistoryEditor | undefined;
  const enabled = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.sessionManager.getSessionFile() !== undefined;
  const report = (ctx: ExtensionContext, action: "read" | "save" | "open", error: unknown) => {
    ctx.ui.notify(`Could not ${action} prompt history: ${processFailure(error).message}`, "warning");
  };
  const search = async (ctx: ExtensionContext, query: string) => {
    if (!enabled(ctx)) {
      ctx.ui.notify("Global prompt history requires a saved interactive session.", "info");
      return;
    }
    const prompts = recentPrompts(path);
    if (prompts.length === 0) {
      ctx.ui.notify("No saved prompts in global history yet.", "info");
      return;
    }
    const editor = ctx.ui.getEditorComponent() === factory ? activeEditor : undefined;
    await pickPrompt(ctx, prompts, query, editor);
  };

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
  pi.on("session_start", (event, ctx) => {
    const editor = ctx.ui.getEditorComponent();
    if (editor !== undefined && editor !== factory) return;
    if (!enabled(ctx)) {
      if (editor !== undefined) ctx.ui.setEditorComponent(undefined);
      return;
    }
    factory = (tui, theme, keys) => {
      const historyEditor = new HistoryEditor(
        tui,
        theme,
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
      );
      // Pi populates arrow history after startup, but renders before binding the replacement editor on session changes.
      if (event.reason !== "startup") {
        for (const entry of ctx.sessionManager.buildContextEntries()) {
          if (entry.type !== "message" || entry.message.role !== "user") continue;
          const { content } = entry.message;
          historyEditor.addToHistory(
            typeof content === "string"
              ? content
              : content
                  .filter((part) => part.type === "text")
                  .map((part) => part.text)
                  .join(""),
          );
        }
      }
      activeEditor = historyEditor;
      return historyEditor;
    };
    ctx.ui.setEditorComponent(factory);
  });
  pi.on("input", (event, ctx) => {
    if (event.source !== "interactive" || !enabled(ctx)) return;
    try {
      rememberPrompt(path, event.text);
    } catch (error) {
      report(ctx, "save", error);
    }
  });
}
