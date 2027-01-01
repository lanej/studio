import type { ExtensionContext, Theme, ThemeBg } from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  type Component,
  type TUI,
  type TuiMainScreen,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

/** Leave space for the transcript, status widgets, and footer around an attached workspace. */
export function attachedPaneHeight(terminalRows: number): number {
  return Math.max(3, Math.floor(terminalRows * 0.7));
}

export const reviewViewport = {
  overlay: true,
  overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" },
} as const;

/** Frame a pane. A title and optional key hints share the horizontal borders. */
export function framePaneRows({
  title,
  body,
  footer,
  width,
  border,
}: {
  title?: string | undefined;
  body: readonly string[];
  footer?: string | undefined;
  width: number;
  border: (text: string) => string;
}): string[] {
  if (width < 2) {
    return [];
  }

  const edge = (left: string, right: string, label: string | undefined) => {
    if (label === undefined || label.length === 0 || width < 7) {
      return border(left + "─".repeat(width - 2) + right);
    }

    const text = truncateToWidth(label, width - 6, "…");

    return (
      border(`${left}─ `) + text + border(` ${"─".repeat(width - 5 - visibleWidth(text))}${right}`)
    );
  };

  return [
    edge("╭", "╮", title),
    ...body.map((line) =>
      width < 5
        ? edge("│", "│", undefined)
        : border("│ ") + truncateToWidth(line, width - 4, "…", true) + border(" │"),
    ),
    edge("╰", "╯", footer),
  ];
}

/** Keep the pane's fill across embedded ANSI resets and selected rows. */
export function paintPaneLine(
  theme: Pick<Theme, "bg" | "getBgAnsi">,
  color: ThemeBg,
  text: string,
): string {
  const background = theme.getBgAnsi(color);

  return theme.bg(
    color,
    text.replaceAll("\x1b[0m", `\x1b[0m${background}`).replaceAll("\x1b[49m", background),
  );
}

/** Retain pointer events inside a focused pane so they cannot scroll the lead underneath. */
export function paneMouse(
  event: TuiMouseEvent,
  scroll?: (delta: number) => void,
): TuiMouseEventResult {
  const delta = event.wheelDelta ?? 0;
  if (event.type === "wheel" && delta !== 0 && scroll) {
    scroll(delta);
    return { handled: true };
  }

  if (event.type === "click" && event.button === "left") {
    return { handled: true, focus: true };
  }

  return { handled: true, render: false };
}

function hasFocusReader(tui: TUI): tui is TUI & Pick<TuiMainScreen, "getFocusedComponent"> {
  return "getFocusedComponent" in tui && typeof tui.getFocusedComponent === "function";
}

export function currentPaneFocus(tui: TUI): Component | null {
  return hasFocusReader(tui) ? tui.getFocusedComponent() : null;
}

export function showAttachedWidget<T>(
  ui: Pick<ExtensionContext["ui"], "setWidget">,
  key: string,
  dismissed: T,
  create: (tui: TUI, theme: Theme, close: (value: T) => void) => Component & { dispose?(): void },
  options: { focus?: boolean } = {},
): Promise<T> {
  return new Promise((resolve) => {
    ui.setWidget(
      key,
      (tui, theme) => {
        const previous = currentPaneFocus(tui);
        let value = dismissed;
        const component = create(tui, theme, (result) => {
          value = result;
          ui.setWidget(key, undefined);
        });
        const dispose = component.dispose?.bind(component);
        component.dispose = () => {
          if (currentPaneFocus(tui) === component) {
            tui.setFocus(previous);
          }

          dispose?.();
          resolve(value);
        };
        if (options.focus !== false) {
          tui.setFocus(component);
        }

        return component;
      },
      { placement: "aboveEditor" },
    );
  });
}
