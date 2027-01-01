import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defaultDisplayRefresh, type StudioConfig } from "../config.ts";
import {
  attachedPaneHeight,
  currentPaneFocus,
  framePaneRows,
  paneMouse,
  paintPaneLine,
} from "../components/floating-pane.ts";
import { isKeyRelease, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { defaultPaneKeybindings } from "../components/pane-keybindings.ts";
import { DecisionEditor } from "./decision-editor.ts";
import {
  closesTaskBrowser,
  taskCloseHint,
  loadTaskSnapshot,
  TaskBrowser,
  type BrowserSource,
} from "./browser.ts";

export type OpenTasks = (
  ctx: ExtensionContext,
  beadId?: string,
  authority?: StudioConfig["beadsService"],
) => Promise<void>;

export interface PanelSource extends BrowserSource {
  focusPane: (id: string, attemptId: string | undefined, signal: AbortSignal) => Promise<void>;
}

type PanelContext = Pick<ExtensionContext, "hasUI"> & {
  ui: Pick<ExtensionContext["ui"], "notify" | "onTerminalInput" | "setWidget">;
};

const browserWidget = "studio:task-browser";
const answerWidget = "studio:worker-answer";

export class TaskPanel {
  private bindings = defaultPaneKeybindings;
  private generation = 0;
  private paneFocus: AbortController | undefined;
  private removeInputGuard: (() => void) | undefined;
  private focusBrowser: (() => void) | undefined;
  private closeAnswer: (() => void) | undefined;
  private closeView: (() => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly refreshMs = defaultDisplayRefresh.tasks_ms) {}

  close(): void {
    this.generation++;
    this.paneFocus?.abort();
    this.paneFocus = undefined;
    this.removeInputGuard?.();
    this.removeInputGuard = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    const close = this.closeView;
    this.closeView = undefined;
    this.closeAnswer?.();
    this.focusBrowser = undefined;
    close?.();
  }

  async editAnswer(
    ctx: PanelContext,
    question: string,
    taskTitle?: string,
  ): Promise<string | undefined> {
    const focusBrowser = this.focusBrowser;
    if (!focusBrowser || this.closeAnswer) {
      return undefined;
    }

    const generation = this.generation;

    // Keep the inspector mounted so its selection and scroll position survive the reply.
    const answer = await new Promise<string | undefined>((resolve, reject) => {
      const finish = (value: string | undefined, removeWidget = true) => {
        if (this.closeAnswer !== cancel) {
          return;
        }

        this.closeAnswer = undefined;
        if (removeWidget) {
          ctx.ui.setWidget(answerWidget, undefined);
        }

        if (this.focusBrowser === focusBrowser) {
          focusBrowser();
        }

        resolve(value);
      };
      const cancel = () => {
        finish(undefined);
      };
      this.closeAnswer = cancel;
      try {
        ctx.ui.setWidget(
          answerWidget,
          (tui, theme) => {
            const editor = new DecisionEditor(
              tui,
              theme,
              question,
              finish,
              this.bindings,
              taskTitle,
            );
            // Pi mounts widgets synchronously. The next key in this read already belongs to the reply.
            tui.setFocus(editor);

            return Object.assign(editor, {
              dispose() {
                // The host may remove widgets during a reload or session switch.
                finish(undefined, false);
              },
            });
          },
          { placement: "aboveEditor" },
        );
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        cancel();
      }
    });
    return generation === this.generation ? answer : undefined;
  }

  async open(
    ctx: PanelContext,
    getSource: (current: () => boolean) => Promise<PanelSource | undefined>,
    initialId?: string,
    bindings = defaultPaneKeybindings,
    refreshMs = this.refreshMs,
  ): Promise<void> {
    if (!ctx.hasUI) {
      return;
    }

    this.close();
    this.bindings = bindings;
    const generation = this.generation;
    const current = () => generation === this.generation;

    // Pi can receive keys before the task widget takes focus. Protect the lead draft if a
    // terminal sends more keys in the same read as the command/shortcut.
    this.removeInputGuard = ctx.ui.onTerminalInput((input) => {
      if (!isKeyRelease(input) && closesTaskBrowser(input, bindings)) {
        this.close();
      }

      return { consume: true };
    });
    const fail = (error: unknown) => {
      if (!current()) {
        return;
      }

      this.close();
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    };
    try {
      await new Promise<void>((resolve, reject) => {
        try {
          ctx.ui.setWidget(
            browserWidget,
            (tui, theme) => {
              const previous = currentPaneFocus(tui);
              this.closeView = () => {
                ctx.ui.setWidget(browserWidget, undefined);
              };
              let browser: TaskBrowser | undefined;
              const schedule = () => {
                if (!current() || !browser) {
                  return;
                }

                const view = browser;
                this.timer = setTimeout(() => {
                  view.refresh().then(schedule, fail);
                }, refreshMs);
                this.timer.unref();
              };
              const start = async () => {
                const source = await getSource(current);
                if (!current()) {
                  return;
                }

                if (!source) {
                  this.close();
                  return;
                }

                const snapshot = await loadTaskSnapshot(source, initialId);
                if (!current()) {
                  return;
                }

                browser = new TaskBrowser(
                  snapshot,
                  source,
                  theme,
                  () => attachedPaneHeight(tui.terminal.rows),
                  () => {
                    tui.requestRender();
                  },
                  (id, attemptId) => {
                    if (id === undefined) {
                      this.close();
                    } else if (!this.paneFocus) {
                      const focus = new AbortController();
                      this.paneFocus = focus;
                      source.focusPane(id, attemptId, focus.signal).then(
                        () => {
                          if (current()) {
                            this.close();
                          }
                        },
                        (error: unknown) => {
                          if (!current()) {
                            return;
                          }

                          this.paneFocus = undefined;
                          ctx.ui.notify(
                            error instanceof Error ? error.message : String(error),
                            "error",
                          );
                        },
                      );
                    }
                  },
                  initialId,
                  bindings,
                );
                schedule();
                tui.requestRender();
              };
              const view: Component & { dispose(): void } = {
                capturesViewportInput: true,
                invalidate() {
                  browser?.invalidate();
                },
                render: (width) => {
                  if (this.closeAnswer) {
                    return [];
                  }

                  return (
                    browser?.render(width) ??
                    framePaneRows({
                      title: theme.bold("Tasks · Loading…"),
                      body: [theme.fg("muted", taskCloseHint(bindings))],
                      width,
                      border: (line) => theme.fg("border", line),
                    })
                      .slice(0, attachedPaneHeight(tui.terminal.rows))
                      .map((line) => paintPaneLine(theme, "userMessageBg", line))
                  );
                },
                handleInput: (input: string) => {
                  if (browser) {
                    browser.handleInput(input);
                  } else if (closesTaskBrowser(input, bindings)) {
                    this.close();
                  }
                },
                handleMouse(event: TuiMouseEvent) {
                  return browser?.handleMouse(event) ?? paneMouse(event);
                },
                dispose: () => {
                  browser?.dispose();
                  this.closeView = undefined;
                  this.focusBrowser = undefined;
                  if (currentPaneFocus(tui) === view || this.closeAnswer) {
                    tui.setFocus(previous);
                  }

                  resolve();
                  if (current()) {
                    this.close();
                  }
                },
              };
              this.focusBrowser = () => {
                tui.setFocus(view);
                tui.requestRender();
              };
              this.focusBrowser();
              this.removeInputGuard?.();
              this.removeInputGuard = undefined;
              void start().catch(fail);
              return view;
            },
            { placement: "aboveEditor" },
          );
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    } finally {
      if (current()) {
        this.close();
      }
    }
  }
}
