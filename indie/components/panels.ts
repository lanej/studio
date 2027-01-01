import {
  getMarkdownTheme,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  matchesKey,
  Text,
  visibleWidth,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { attachedPaneHeight, framePaneRows, paintPaneLine, paneMouse } from "./floating-pane.ts";
import { NavigationKey } from "./navigation.ts";
import type { PaneKeybindings } from "./pane-keybindings.ts";
import { showWorkspace } from "./workspace.ts";

type CustomContext = { ui: Pick<ExtensionContext["ui"], "custom"> };

type PanelTheme = Pick<Theme, "fg" | "bold">;

export type PanelContent = (theme: PanelTheme) => Component;

export function markdownGlyphTheme(paint: (glyph: string) => string | undefined) {
  const theme = getMarkdownTheme();
  return { ...theme, code: (text: string) => paint(text) ?? theme.code(text) };
}

export function markdownPanel(
  lead: string,
  primary: string,
  secondary = "",
  appendix = "",
  theme = getMarkdownTheme(),
): Component {
  const block = (source: string) => new Markdown(selectorText(source), 0, 0, theme);
  const heading = block(lead);
  const main = block(primary);
  const context = block(secondary);
  const trailing = block(appendix);

  return {
    invalidate() {
      heading.invalidate();
      main.invalidate();
      context.invalidate();
      trailing.invalidate();
    },
    render(width) {
      if (width <= 0) {
        return [];
      }

      const intro = heading.render(width);
      const gap = intro.length > 0 && primary.length > 0 ? [""] : [];
      const end = appendix.length === 0 ? [] : ["", ...trailing.render(width)];
      if (width < 84 || secondary.length === 0) {
        return [
          ...intro,
          ...gap,
          ...main.render(width),
          ...(secondary.length === 0 ? [] : ["", ...context.render(width)]),
          ...end,
        ];
      }

      const gutter = 4;
      const leftWidth = Math.floor((width - gutter) * 0.56);
      const left = main.render(leftWidth);
      const right = context.render(width - leftWidth - gutter);
      const columns = Array.from({ length: Math.max(left.length, right.length) }, (_, row) => {
        const line = left[row] ?? "";

        return right[row] === undefined
          ? line
          : line + " ".repeat(Math.max(0, leftWidth + gutter - visibleWidth(line))) + right[row];
      });
      return [...intro, ...gap, ...columns, ...end];
    },
  };
}

export async function showTask(
  ctx: CustomContext,
  details: string | PanelContent,
  workspace?: PaneKeybindings["workspace"],
): Promise<void> {
  const create = (
    tui: TUI,
    theme: Theme,
    done: (result: undefined) => void,
    height: () => number,
  ): Component => {
    const text =
      typeof details === "string" ? new Text(theme.fg("text", details), 0, 0) : details(theme);
    let offset = 0;
    let maximum = 0;

    return {
      invalidate() {
        text.invalidate();
      },
      render(width) {
        const lines = text.render(Math.max(1, width - 4));
        const page = Math.max(0, height() - 2);
        maximum = Math.max(0, lines.length - page);
        offset = Math.min(offset, maximum);

        return framePaneRows({
          body: lines.slice(offset, offset + page),
          footer: theme.fg("muted", maximum > 0 ? "j/k scroll   Esc close" : "Esc close"),
          width,
          border: (line) => theme.fg("border", line),
        }).map((line) => paintPaneLine(theme, "userMessageBg", line));
      },
      handleMouse(event) {
        return paneMouse(event, (delta) => {
          offset = Math.max(0, Math.min(maximum, offset + delta));
        });
      },
      handleInput(input) {
        if (
          matchesKey(input, NavigationKey.Escape) ||
          matchesKey(input, NavigationKey.Enter) ||
          matchesKey(input, NavigationKey.Cancel)
        ) {
          done(undefined);
        } else if (
          matchesKey(input, NavigationKey.Down) ||
          matchesKey(input, NavigationKey.VimDown)
        ) {
          offset = Math.min(maximum, offset + 1);
        } else if (matchesKey(input, NavigationKey.Up) || matchesKey(input, NavigationKey.VimUp)) {
          offset = Math.max(0, offset - 1);
        }

        tui.requestRender();
      },
    };
  };
  if (workspace) {
    await showWorkspace(ctx, undefined, create, workspace);
  } else {
    await ctx.ui.custom<undefined>((tui, theme, _keys, done) =>
      create(tui, theme, done, () => attachedPaneHeight(tui.terminal.rows)),
    );
  }
}
