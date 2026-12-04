import {
  CustomEditor,
  getAgentDir,
  getSelectListTheme,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionUIContext,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  fuzzyFilter,
  Input,
  matchesKey,
  SelectList,
  truncateToWidth,
  type EditorTheme,
  type TUI,
} from "@earendil-works/pi-tui";
import { join } from "node:path";
import { processFailure } from "../../process.ts";
import { recentPrompts, rememberPrompt } from "../../sessions/prompt-history.ts";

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

function pickPrompt(ctx: ExtensionContext, prompts: string[], query: string): Promise<string | undefined> {
  return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
    const input = new Input({ placeholder: "Fuzzy search prompts" });
    input.setValue(query);
    const listTheme = getSelectListTheme();
    const makeList = () => {
      const matches = fuzzyFilter(prompts, input.getValue(), (prompt) => prompt);
      const list = new SelectList(
        matches.map((prompt) => ({ value: prompt, label: prompt.replace(/\s+/gu, " ") })),
        Math.max(1, Math.min(8, tui.terminal.rows - 8)),
        listTheme,
      );
      list.onSelect = ({ value }) => {
        done(value);
      };
      list.onCancel = () => {
        done(undefined);
      };
      return { list, count: matches.length };
    };
    let results = makeList();
    const navigation = ["up", "down", "pageUp", "pageDown", "confirm", "cancel"] as const;
    const confirm = keys.getKeys("tui.select.confirm").join("/");
    const cancel = keys.getKeys("tui.select.cancel").join("/");
    const hint = [
      ...(confirm === "" ? [] : [`${confirm} to recall`]),
      ...(cancel === "" ? [] : [`${cancel} to close`]),
    ].join(" · ");

    return {
      get focused() {
        return input.focused;
      },
      set focused(value: boolean) {
        input.focused = value;
      },
      invalidate() {
        input.invalidate();
        results.list.invalidate();
      },
      render(width) {
        return [
          theme.fg("accent", truncateToWidth("Prompt history", width)),
          ...input.render(width),
          ...(results.count === 0
            ? [theme.fg("muted", truncateToWidth("No matching prompts", width))]
            : results.list.render(width)),
          theme.fg("dim", truncateToWidth(hint, width)),
        ];
      },
      handleInput(data) {
        if (navigation.some((key) => keys.matches(data, `tui.select.${key}`))) {
          results.list.handleInput(data);
        } else {
          const before = input.getValue();
          input.handleInput(data);
          if (input.getValue() !== before) results = makeList();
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
