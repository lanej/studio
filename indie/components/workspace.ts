import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  isKeyRelease,
  isKeyRepeat,
  truncateToWidth,
  visibleWidth,
  type Component,
  type OverlayHandle,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  attachedPaneHeight,
  currentPaneFocus,
  paintPaneLine,
  reviewViewport,
  showAttachedWidget,
} from "./floating-pane.ts";

import { FooterStatus, morrisLabel } from "./status.ts";
import { matchesPaneKey, paneKeyHint, type PaneKeybindings } from "./pane-keybindings.ts";

type WorkspaceContext = {
  ui: Pick<ExtensionUIContext, "custom"> & Partial<Pick<ExtensionUIContext, "setStatus">>;
};

type WorkspaceOptions = NonNullable<Parameters<ExtensionUIContext["custom"]>[1]>;

type WorkspaceComponent = Component & { focused?: boolean; dispose?(): void };

type WorkspaceFactory<T> = (
  tui: TUI,
  theme: Theme,
  done: (result: T) => void,
  height: () => number,
) => WorkspaceComponent;

type WorkspaceActivation = (active: boolean) => void;

const workspaces = new WeakMap<TUI, WorkspaceActivation[]>();

function activateWorkspace(tui: TUI, setActive: WorkspaceActivation, drawer = false): () => void {
  const stack = workspaces.get(tui) ?? [];
  workspaces.set(tui, stack);
  if (drawer && stack.length > 0) {
    stack.unshift(setActive);
    setActive(false);
  } else {
    stack.at(-1)?.(false);
    stack.push(setActive);
    setActive(true);
  }

  return () => {
    const wasActive = stack.at(-1) === setActive;
    stack.splice(stack.indexOf(setActive), 1);
    if (wasActive) {
      stack.at(-1)?.(true);
    }

    if (stack.length === 0) {
      workspaces.delete(tui);
    }
  };
}

export function showWorkspace<T>(
  ctx: WorkspaceContext,
  dismissed: T,
  create: WorkspaceFactory<T>,
  keys: PaneKeybindings["workspace"],
  blocked?: WorkspaceOptions["blocked"],
): Promise<T> {
  const reopenHint = paneKeyHint(keys.toggle, "reopen");
  let handle: OverlayHandle | undefined;
  let syncOnMount: (() => void) | undefined;
  let finishOnMount: (() => void) | undefined;

  return ctx.ui.custom<T>(
    (tui, theme, _keys, done) => {
      const height = () => Math.max(0, tui.terminal.rows - 1);
      const panel = create(
        tui,
        theme,
        (result) => {
          if (handle) {
            done(result);
          } else {
            finishOnMount ??= () => {
              done(result);
            };
          }
        },
        height,
      );
      let displayed = false;
      let hidden = false;
      let active = false;
      let returnFocus: Component | null = null;
      const update = () => {
        displayed = false;
        handle?.setHidden(!active || hidden);
        if (active) {
          ctx.ui.setStatus?.(FooterStatus.Workspace, hidden ? reopenHint : undefined);
        }
      };
      const deactivate = activateWorkspace(tui, (next) => {
        active = next;
        if (active && !handle) {
          returnFocus = currentPaneFocus(tui);
        }

        update();
      });
      syncOnMount = update;
      const unsubscribe = tui.addInputListener((input) => {
        if (!active || !handle || !matchesPaneKey(input, keys.toggle)) {
          return undefined;
        }

        if (hidden ? currentPaneFocus(tui) !== returnFocus : !handle.isFocused()) {
          return undefined;
        }

        if (!isKeyRelease(input) && !isKeyRepeat(input)) {
          hidden = !hidden;
          update();
        }

        return { consume: true };
      });

      return {
        get focused() {
          return panel.focused === true;
        },
        set focused(value: boolean) {
          if ("focused" in panel) {
            panel.focused = value;
          }
        },
        capturesViewportInput: true,
        invalidate() {
          displayed = false;
          panel.invalidate();
        },
        render(width) {
          const rows = height();
          const lines = rows === 0 ? [] : panel.render(width).slice(0, rows);
          const paint = (line: string) =>
            paintPaneLine(theme, "userMessageBg", truncateToWidth(line, width, "", true));
          displayed = true;

          return [
            ...Array.from({ length: rows }, (_, row) => paint(lines[row] ?? "")),
            workspaceFooter(theme, width, keys, morrisLabel),
          ];
        },
        handleInput(input) {
          if (displayed) {
            panel.handleInput?.(input);
          }
        },
        handleMouse(event) {
          if (displayed && event.y < event.height - 1) {
            return panel.handleMouse?.(event) ?? { handled: true, render: false };
          }

          return { handled: true, render: false };
        },
        dispose() {
          unsubscribe();
          if (active) {
            ctx.ui.setStatus?.(FooterStatus.Workspace, undefined);
          }

          deactivate();
          panel.dispose?.();
          done(dismissed);
        },
      };
    },
    {
      ...reviewViewport,
      ...(blocked === undefined ? {} : { blocked }),
      onHandle(opened) {
        handle = opened;
        syncOnMount?.();
        finishOnMount?.();
      },
    },
  );
}

function workspaceFooter(
  theme: Theme,
  width: number,
  keys: PaneKeybindings["workspace"],
  identity = "",
): string {
  const hint = paneKeyHint(keys.toggle, "hide to conversation");
  const label = [identity, hint].filter(Boolean).join("   ");

  return paintPaneLine(
    theme,
    "userMessageBg",
    truncateToWidth(
      theme.fg("muted", ` ${width > visibleWidth(label) || hint === "" ? label : hint}`),
      width,
      "",
      true,
    ),
  );
}

export function showWorkspaceDrawer(
  ui: Pick<ExtensionUIContext, "setStatus" | "setWidget">,
  create: WorkspaceFactory<undefined>,
  visibilityChanged: (visible: boolean) => void,
  keys: PaneKeybindings["workspace"],
): Promise<undefined> {
  const reopenHint = paneKeyHint(keys.toggle, "reopen");

  return showAttachedWidget(
    ui,
    FooterStatus.Workspace,
    undefined,
    (tui, theme, done) => {
      const previous = currentPaneFocus(tui);
      const height = () =>
        attachedPaneHeight(tui.terminal.rows) - (keys.toggle.length === 0 ? 0 : 1);
      const panel = create(tui, theme, done, height);
      let hidden = false;
      let active = false;
      let displayed = false;
      const update = () => {
        const visible = active && !hidden;
        displayed = false;
        if (visible) {
          tui.setFocus(drawer);
        } else if (currentPaneFocus(tui) === drawer) {
          tui.setFocus(previous);
        }

        if (active) {
          ui.setStatus(FooterStatus.Workspace, hidden ? reopenHint : undefined);
        }

        visibilityChanged(visible);
        tui.requestRender();
      };
      const unsubscribe = tui.addInputListener((input) => {
        if (!active || !matchesPaneKey(input, keys.toggle)) {
          return undefined;
        }

        if (currentPaneFocus(tui) !== (hidden ? previous : drawer)) {
          return undefined;
        }

        if (!isKeyRelease(input) && !isKeyRepeat(input)) {
          hidden = !hidden;
          update();
        }

        return { consume: true };
      });
      const drawer: WorkspaceComponent = {
        capturesViewportInput: true,
        hideInactiveCursors: true,
        invalidate() {
          displayed = false;
          panel.invalidate();
        },
        render(width) {
          displayed = active && !hidden;
          if (!displayed) {
            return [];
          }

          return [
            ...panel.render(width).slice(0, height()),
            ...(keys.toggle.length === 0 ? [] : [workspaceFooter(theme, width, keys)]),
          ];
        },
        handleInput(input) {
          if (displayed) {
            panel.handleInput?.(input);
          }
        },
        handleMouse(event) {
          if (displayed && event.y < event.height - 1) {
            return panel.handleMouse?.(event) ?? { handled: true, render: false };
          }

          return { handled: true, render: false };
        },
        dispose() {
          unsubscribe();
          if (active) {
            ui.setStatus(FooterStatus.Workspace, undefined);
          }

          deactivate();
          panel.dispose?.();
          visibilityChanged(false);
        },
      };
      const deactivate = activateWorkspace(tui, (next) => {
        active = next;
        update();
      });
      return drawer;
    },
    { focus: false },
  );
}
