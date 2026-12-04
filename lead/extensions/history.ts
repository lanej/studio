import {
  CustomEditor,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionUIContext,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  getSelectPageIndex,
  Input,
  matchesKey,
  truncateToWidth,
  wrapTextWithAnsi,
  type EditorTheme,
  type TUI,
} from "@earendil-works/pi-tui";
import { join } from "node:path";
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

  constructor(
    tui: TUI,
    theme: EditorTheme,
    private readonly keys: KeybindingsManager,
    private readonly load: () => string[],
    private readonly search: () => void,
  ) {
    super(tui, theme, keys, { embedWorkingStatus: true });
  }

  override setText(text: string): void {
    this.browsing = undefined;
    super.setText(text);
  }

  override handleInput(data: string): void {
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

function markedPrompt(match: PromptMatch, underline: (text: string) => string, width: number): string {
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
    text += match.label.slice(cursor, start) + underline(match.label.slice(start, end));
    cursor = end;
  }
  return truncateToWidth(text + match.label.slice(cursor), Math.max(1, width));
}

function pickPrompt(ctx: ExtensionContext, prompts: string[], query: string): Promise<string | undefined> {
  return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
    const input = new Input({ placeholder: "Fuzzy search prompts" });
    input.setValue(query);
    const candidates = prompts.map((prompt) => ({ prompt, label: prompt.replace(/\s+/gu, " "), positions: [] }));
    let matches = matchPrompts(candidates, query);
    let selected = 0;
    let preview = false;
    let offset = 0;
    let pageSize = 1;
    let wrapped: { prompt: string; width: number; lines: string[] } | undefined;
    const confirm = keys.getKeys("tui.select.confirm").join("/");
    const cancel = keys.getKeys("tui.select.cancel").join("/");
    const hints = [
      "ctrl+p/n move",
      "ctrl+/ preview",
      ...(confirm === "" ? [] : [`${confirm} recall`]),
      ...(cancel === "" ? [] : [`${cancel} close`]),
    ];
    const height = () => Math.max(1, Math.min(8, tui.terminal.rows - 8));
    const select = (index: number) => {
      if (matches.length === 0) return;
      selected = (index + matches.length) % matches.length;
      offset = 0;
    };

    return {
      get focused() {
        return input.focused;
      },
      set focused(value: boolean) {
        input.focused = value;
      },
      invalidate() {
        input.invalidate();
        wrapped = undefined;
      },
      render(width) {
        const limit = height();
        const prompt = matches[selected]?.prompt;
        const sideBySide = preview && prompt !== undefined && width >= 86;
        const paneWidth = sideBySide ? Math.floor(width * 0.4) : width;
        const resultHeight = preview && !sideBySide ? Math.max(1, Math.floor(limit / 2)) : limit;
        pageSize = resultHeight;
        const start = Math.min(Math.max(0, selected - resultHeight + 1), Math.max(0, matches.length - resultHeight));
        const rows = matches.slice(start, start + resultHeight).map((match, index) => {
          const current = start + index === selected;
          const suffix = markedPrompt(match, (text) => theme.underline(text), paneWidth - 3);
          return current
            ? theme.bg("selectedBg", truncateToWidth(theme.fg("accent", `→ ${suffix}`), paneWidth, "", true))
            : `  ${suffix}`;
        });
        if (rows.length === 0) {
          const message =
            input.getValue().trim().length > historyQueryLimit
              ? `Search up to ${String(historyQueryLimit)} characters`
              : "No matching prompts";
          rows.push(theme.fg("muted", truncateToWidth(message, paneWidth)));
        }

        if (preview && prompt !== undefined && limit >= 2) {
          const previewWidth = sideBySide ? width - paneWidth - 3 : width;
          const previewHeight = sideBySide ? limit : Math.max(1, limit - rows.length);
          if (wrapped?.prompt !== prompt || wrapped.width !== previewWidth) {
            wrapped = {
              prompt,
              width: previewWidth,
              lines: wrapTextWithAnsi(prompt.replace(/\t/gu, "    "), previewWidth),
            };
          }
          const heading = theme.fg("muted", truncateToWidth("Prompt preview · ctrl+j/k scroll", previewWidth));
          const bodyHeight = Math.max(1, previewHeight - 1);
          offset = Math.max(0, Math.min(offset, wrapped.lines.length - bodyHeight));
          const previewRows = [heading, ...wrapped.lines.slice(offset, offset + bodyHeight)];
          if (sideBySide) {
            for (const [index, line] of previewRows.entries()) {
              rows[index] =
                `${truncateToWidth(rows[index] ?? "", paneWidth, "", true)}${theme.fg("border", " │ ")}${line}`;
            }
          } else {
            rows.push(...previewRows);
          }
        }

        return [
          theme.fg("accent", truncateToWidth("Prompt history", width)),
          ...input.render(width),
          ...rows,
          ...wrapTextWithAnsi(hints.join(" · "), width).map((line) => theme.fg("dim", line)),
        ];
      },
      handleInput(data) {
        const pageIndex = getSelectPageIndex(keys, data, selected, matches.length, pageSize);
        if (keys.matches(data, "tui.select.cancel")) {
          done(undefined);
        } else if (matchesKey(data, "ctrl+/") || matchesKey(data, "ctrl+_")) {
          preview = !preview;
        } else if (preview && (matchesKey(data, "ctrl+j") || matchesKey(data, "ctrl+k"))) {
          offset += matchesKey(data, "ctrl+j") ? 1 : -1;
        } else if (keys.matches(data, "tui.select.confirm")) {
          const match = matches[selected];
          if (match !== undefined) done(match.prompt);
        } else if (matchesKey(data, "ctrl+p") || keys.matches(data, "tui.select.up")) {
          select(selected - 1);
        } else if (matchesKey(data, "ctrl+n") || keys.matches(data, "tui.select.down")) {
          select(selected + 1);
        } else if (pageIndex !== undefined) {
          select(pageIndex);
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
  });
}

export function registerPromptHistory(pi: ExtensionAPI): void {
  const path = join(getAgentDir(), "studio-prompt-history.sqlite");
  let factory: EditorFactory | undefined;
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
    const selected = await pickPrompt(ctx, prompts, query);
    if (selected !== undefined) ctx.ui.setEditorText(selected);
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
