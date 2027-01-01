import {
  getMarkdownTheme,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { createSelector, selectorLinks } from "@lanej/pi-components";
import { Input, Markdown, matchesKey, type Component, type TUI } from "@earendil-works/pi-tui";
import { framePaneRows, paintPaneLine } from "../components/floating-pane.ts";
import { NavigationKey } from "../components/navigation.ts";
import type { PaneKeybindings } from "../components/pane-keybindings.ts";
import { showWorkspace } from "../components/workspace.ts";
import type { DecisionPrompt } from "./model.ts";

interface DecisionAnnotation {
  text: string;
  accent?: boolean;
}

export interface DecisionPanelPrompt extends Omit<DecisionPrompt, "options"> {
  annotations?: DecisionAnnotation[] | undefined;
  options: (DecisionPrompt["options"][number] & {
    annotations?: DecisionAnnotation[] | undefined;
  })[];
}

export type DecisionAnswer = { kind: "option" | "custom"; text: string };

export async function askDecision(
  ctx: ExtensionContext,
  prompt: DecisionPanelPrompt,
  signal?: AbortSignal,
  workspace?: PaneKeybindings["workspace"],
): Promise<DecisionAnswer | undefined> {
  const aborted = () => signal?.aborted === true;
  if (aborted()) {
    return undefined;
  }

  if (prompt.options.length > 0) {
    const selected = await chooseOption(ctx, prompt, signal, workspace);
    if (selected === undefined || aborted()) {
      return undefined;
    }

    const choice = prompt.options[selected];
    if (choice !== undefined) {
      return { kind: "option", text: choice.label };
    }
  }

  const title = [
    selectorLinks(prompt.question),
    ...(prompt.context === undefined ? [] : [selectorLinks(prompt.context)]),
    ...(prompt.annotations ?? []).map(({ text }) => text),
  ].join("\n\n");
  const text = workspace
    ? await typeWorkspaceAnswer(ctx, prompt, title, workspace, signal)
    : (await ctx.ui.input(title, undefined, signal === undefined ? undefined : { signal }))?.trim();
  if (text === undefined || text === "" || aborted()) {
    return undefined;
  }

  if (text.length > 2000) {
    throw new Error("Use at most 2000 characters in a decision answer");
  }

  return { kind: "custom", text };
}

async function chooseOption(
  ctx: ExtensionContext,
  prompt: DecisionPanelPrompt,
  signal: AbortSignal | undefined,
  workspace: PaneKeybindings["workspace"] | undefined,
): Promise<number | undefined> {
  if (signal?.aborted === true) {
    return undefined;
  }

  const create = (
    tui: TUI,
    theme: Theme,
    done: (value: number | undefined) => void,
    available: () => number,
  ): Component & { dispose(): void } => {
    const annotations = (items: DecisionAnnotation[] | undefined) =>
      (items ?? []).map(({ text, accent }) => (accent === true ? theme.fg("accent", text) : text));
    const cancel = () => {
      done(undefined);
    };
    let choiceHeight = 5;
    const selector = createSelector({
      title: prompt.question,
      context: prompt.context,
      annotations: annotations(prompt.annotations),
      items: [
        ...prompt.options.map((item) => {
          const { tradeoffs } = item;
          const recommendation =
            prompt.recommendation?.option === item.label ? prompt.recommendation : undefined;

          return {
            ...item,
            marker: recommendation === undefined ? undefined : theme.fg("accent", theme.bold("★")),
            comparison:
              tradeoffs === undefined && recommendation === undefined
                ? undefined
                : {
                    heading: tradeoffs === undefined ? undefined : "Trade-offs",
                    points:
                      tradeoffs === undefined
                        ? []
                        : [
                            ...tradeoffs.benefits.map(({ text, weight }) => ({
                              mark: theme.fg("success", theme.bold("↑".repeat(weight))),
                              text,
                            })),
                            ...tradeoffs.costs.map(({ text, weight }) => ({
                              mark: theme.fg("error", theme.bold("↓".repeat(weight))),
                              text,
                            })),
                            ...(tradeoffs.condition === undefined
                              ? []
                              : [
                                  {
                                    mark: theme.fg("warning", theme.bold("◇")),
                                    text: tradeoffs.condition,
                                  },
                                ]),
                          ],
                    note:
                      recommendation === undefined
                        ? undefined
                        : {
                            heading: "Model recommendation",
                            text: recommendation.rationale,
                            symbol: "★",
                          },
                  },
            annotations: annotations(item.annotations),
          };
        }),
        { label: "Type an answer", description: "" },
      ],
      theme: {
        accent: (text) => theme.fg("accent", text),
        muted: (text) => theme.fg("muted", text),
        bold: (text) => theme.bold(text),
        selected: (text) => theme.style(text, { bg: "selectedBg" }),
        markdown: getMarkdownTheme(),
      },
      height: () => choiceHeight,
      requestRender: () => {
        tui.requestRender();
      },
      onSelect: done,
    });
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted === true) {
      queueMicrotask(cancel);
    }

    let choicesVisible = false;

    return {
      ...selector,
      capturesViewportInput: true,
      render(width) {
        const height = available();
        choicesVisible =
          height >= 5 && width >= 12 && (workspace !== undefined || tui.terminal.rows >= 7);
        const inner = Math.max(1, width - 4);
        choiceHeight = height - 2;
        const body = choicesVisible ? selector.render(inner) : ["Resize · Esc cancel"];

        return framePaneRows({
          title: choicesVisible ? theme.bold("Decision") : undefined,
          body: body.slice(0, Math.max(0, height - 2)),
          footer: choicesVisible ? theme.fg("muted", selector.keyHints(width - 6)) : undefined,
          width,
          border: (line) => theme.fg("borderAccent", line),
        })
          .slice(0, height)
          .map((line) => paintPaneLine(theme, "userMessageBg", line));
      },
      handleInput(input) {
        if (choicesVisible) {
          selector.handleInput(input);
        } else if (
          matchesKey(input, NavigationKey.Escape) ||
          matchesKey(input, NavigationKey.Cancel)
        ) {
          cancel();
        }
      },
      dispose() {
        signal?.removeEventListener("abort", cancel);
      },
    };
  };
  const blocked = { kind: "permission", message: prompt.question } as const;
  if (workspace) {
    return showWorkspace<number | undefined>(ctx, undefined, create, workspace, blocked);
  }

  return ctx.ui.custom<number | undefined>(
    (tui, theme, _keys, done) =>
      create(tui, theme, done, () =>
        Math.max(3, tui.terminal.rows - Math.max(4, Math.floor(tui.terminal.rows * 0.16))),
      ),
    { blocked },
  );
}

function typeWorkspaceAnswer(
  ctx: ExtensionContext,
  prompt: DecisionPanelPrompt,
  title: string,
  workspace: PaneKeybindings["workspace"],
  signal?: AbortSignal,
): Promise<string | undefined> {
  return showWorkspace<string | undefined>(
    ctx,
    undefined,
    (tui, theme, done, height) => {
      const question = new Markdown(title, 0, 0, getMarkdownTheme());
      const answer = new Input({ prompt: "> ", placeholder: "Your answer" });
      let offset = 0;
      let limit = 0;
      let usable = false;
      let error = "";
      const cancel = () => {
        done(undefined);
      };
      answer.onEscape = cancel;
      answer.onSubmit = (value) => {
        const text = value.trim();
        if (text === "" || text.length > 2000) {
          error =
            text === ""
              ? "Type an answer before submitting."
              : "Use at most 2000 characters in a decision answer.";
          tui.requestRender();
        } else {
          done(text);
        }
      };
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted === true) {
        queueMicrotask(cancel);
      }

      return {
        get focused() {
          return answer.focused;
        },
        set focused(value: boolean) {
          answer.focused = value;
        },
        invalidate() {
          question.invalidate();
          answer.invalidate();
        },
        render(width) {
          usable = height() >= 6 && width >= 12;
          const rows = Math.max(0, height() - 4);
          const inner = Math.max(1, width - 4);
          const lines = question.render(inner);
          limit = Math.max(0, lines.length - rows);
          offset = Math.min(offset, limit);

          return framePaneRows({
            title: theme.bold("Decision"),
            body: usable
              ? [
                  ...lines.slice(offset, offset + rows),
                  theme.fg("warning", error),
                  ...answer.render(inner),
                ]
              : ["Resize · Esc cancel"],
            footer: usable
              ? theme.fg("muted", "Enter answer · PgUp/PgDn scroll · Esc cancel")
              : undefined,
            width,
            border: (line) => theme.fg("borderAccent", line),
          });
        },
        handleInput(input) {
          if (matchesKey(input, NavigationKey.Escape) || matchesKey(input, NavigationKey.Cancel)) {
            cancel();
          } else if (usable) {
            if (matchesKey(input, "pageUp")) {
              offset = Math.max(0, offset - Math.max(1, height() - 4));
            } else if (matchesKey(input, "pageDown")) {
              offset = Math.min(limit, offset + Math.max(1, height() - 4));
            } else {
              answer.handleInput(input);
            }

            tui.requestRender();
          }
        },
        dispose() {
          signal?.removeEventListener("abort", cancel);
        },
      };
    },
    workspace,
    { kind: "permission", message: prompt.question },
  );
}
