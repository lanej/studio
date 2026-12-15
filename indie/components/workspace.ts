import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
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

import { morrisLabel } from "./status.ts";

type WorkspaceContext = { ui: Pick<ExtensionUIContext, "custom"> & Partial<Pick<ExtensionUIContext, "setStatus">> };
type WorkspaceOptions = NonNullable<Parameters<ExtensionUIContext["custom"]>[1]>;
type WorkspaceComponent = Component & { focused?: boolean; dispose?(): void };
type WorkspaceFactory<T> = (
  tui: TUI,
  theme: Theme,
  done: (result: T) => void,
  height: () => number,
) => WorkspaceComponent;

const activeWorkspaces = new WeakMap<TUI, () => void>();
const workspaceStatus = "indie:socrates-workspace";

export function showWorkspace<T>(
  ctx: WorkspaceContext,
  dismissed: T,
  create: WorkspaceFactory<T>,
  blocked?: WorkspaceOptions["blocked"],
): Promise<T> {
  let handle: OverlayHandle | undefined;
  let finishOnMount: (() => void) | undefined;
  return ctx.ui.custom<T>(
    (tui, theme, _keys, done) => {
      const reopen = activeWorkspaces.get(tui);
      if (reopen) {
        reopen();
        queueMicrotask(() => {
          done(dismissed);
        });
        return { render: () => [], invalidate() {} };
      }

      const height = () => Math.max(0, tui.terminal.rows - 1);
      const panel = create(
        tui,
        theme,
        (result) => {
          if (handle) done(result);
          else
            finishOnMount ??= () => {
              done(result);
            };
        },
        height,
      );
      let displayed = false;
      const setHidden = (hidden: boolean) => {
        if (!handle || handle.isHidden() === hidden) return;
        displayed = false;
        handle.setHidden(hidden);
        ctx.ui.setStatus?.(workspaceStatus, hidden ? "F6 reopen" : undefined);
      };
      activeWorkspaces.set(tui, () => {
        setHidden(false);
      });
      const unsubscribe = tui.addInputListener((input) => {
        if (!handle || !matchesKey(input, "f6")) return undefined;
        setHidden(!handle.isHidden());
        return { consume: true };
      });

      return {
        get focused() {
          return panel.focused === true;
        },
        set focused(value: boolean) {
          if ("focused" in panel) panel.focused = value;
        },
        capturesViewportInput: true,
        invalidate() {
          displayed = false;
          panel.invalidate();
        },
        render(width) {
          const rows = height();
          const lines = rows === 0 ? [] : panel.render(width).slice(0, rows);
          const paint = (line: string) => paintPaneLine(theme, "userMessageBg", truncateToWidth(line, width, "", true));
          displayed = true;
          return [
            ...Array.from({ length: rows }, (_, row) => paint(lines[row] ?? "")),
            workspaceFooter(theme, width, morrisLabel),
          ];
        },
        handleInput(input) {
          if (displayed) panel.handleInput?.(input);
        },
        handleMouse(event) {
          if (displayed && event.y < event.height - 1)
            return panel.handleMouse?.(event) ?? { handled: true, render: false };
          return { handled: true, render: false };
        },
        dispose() {
          unsubscribe();
          activeWorkspaces.delete(tui);
          ctx.ui.setStatus?.(workspaceStatus, undefined);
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
        finishOnMount?.();
      },
    },
  );
}

function workspaceFooter(theme: Theme, width: number, identity?: string): string {
  const hint = " F6 hide to conversation";
  const label = identity === undefined ? hint : ` ${identity}  ${hint}`;
  return paintPaneLine(
    theme,
    "userMessageBg",
    truncateToWidth(theme.fg("muted", width >= visibleWidth(label) ? label : hint), width, "", true),
  );
}

export function showWorkspaceDrawer(
  ui: Pick<ExtensionUIContext, "setStatus" | "setWidget">,
  create: WorkspaceFactory<undefined>,
  visibilityChanged: (visible: boolean) => void,
): Promise<undefined> {
  return showAttachedWidget(
    ui,
    workspaceStatus,
    undefined,
    (tui, theme, done) => {
      const reopen = activeWorkspaces.get(tui);
      if (reopen) {
        reopen();
        queueMicrotask(() => {
          done(undefined);
        });
        return { render: () => [], invalidate() {} };
      }

      const previous = currentPaneFocus(tui);
      const height = () => attachedPaneHeight(tui.terminal.rows) - 1;
      const panel = create(tui, theme, done, height);
      let hidden = false;
      let displayed = false;
      const setHidden = (next: boolean) => {
        if (hidden === next) return;
        hidden = next;
        displayed = false;
        tui.setFocus(hidden ? previous : drawer);
        ui.setStatus(workspaceStatus, hidden ? "F6 reopen" : undefined);
        visibilityChanged(!hidden);
        tui.requestRender();
      };
      const unsubscribe = tui.addInputListener((input) => {
        if (!matchesKey(input, "f6")) return undefined;
        setHidden(!hidden);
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
          displayed = !hidden;
          if (hidden) return [];
          return [...panel.render(width).slice(0, height()), workspaceFooter(theme, width)];
        },
        handleInput(input) {
          if (displayed) panel.handleInput?.(input);
        },
        handleMouse(event) {
          if (displayed && event.y < event.height - 1)
            return panel.handleMouse?.(event) ?? { handled: true, render: false };
          return { handled: true, render: false };
        },
        dispose() {
          unsubscribe();
          activeWorkspaces.delete(tui);
          ui.setStatus(workspaceStatus, undefined);
          panel.dispose?.();
          visibilityChanged(false);
        },
      };
      activeWorkspaces.set(tui, () => {
        setHidden(false);
      });
      visibilityChanged(true);
      tui.setFocus(drawer);
      return drawer;
    },
    { focus: false },
  );
}
