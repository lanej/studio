import { getMarkdownTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSelector, selectorLinks } from "@lanej/pi-components";
import { matchesKey } from "@earendil-works/pi-tui";
import { framePaneRows, paintPaneLine } from "../components/floating-pane.ts";
import { NavigationKey } from "../components/navigation.ts";
import type { DecisionPrompt } from "./model.ts";

interface DecisionAnnotation {
  text: string;
  accent?: boolean;
}

export interface DecisionPanelPrompt extends Omit<DecisionPrompt, "options"> {
  annotations?: DecisionAnnotation[] | undefined;
  options: (DecisionPrompt["options"][number] & { annotations?: DecisionAnnotation[] | undefined })[];
}

export type DecisionAnswer = { kind: "option" | "custom"; text: string };

export async function askDecision(
  ctx: ExtensionContext,
  prompt: DecisionPanelPrompt,
  signal?: AbortSignal,
): Promise<DecisionAnswer | undefined> {
  const aborted = () => signal?.aborted === true;
  if (aborted()) return undefined;
  if (prompt.options.length > 0) {
    const selected = await chooseOption(ctx, prompt, signal);
    if (selected === undefined || aborted()) return undefined;
    const choice = prompt.options[selected];
    if (choice !== undefined) return { kind: "option", text: choice.label };
  }
  const title = [
    selectorLinks(prompt.question),
    ...(prompt.context === undefined ? [] : [selectorLinks(prompt.context)]),
    ...(prompt.annotations ?? []).map(({ text }) => text),
  ].join("\n\n");
  const text = (await ctx.ui.input(title, undefined, signal === undefined ? undefined : { signal }))?.trim();
  if (text === undefined || text === "" || aborted()) return undefined;
  if (text.length > 2000) throw new Error("Use at most 2000 characters in a decision answer");
  return { kind: "custom", text };
}

async function chooseOption(
  ctx: ExtensionContext,
  prompt: DecisionPanelPrompt,
  signal?: AbortSignal,
): Promise<number | undefined> {
  if (signal?.aborted === true) return undefined;
  return ctx.ui.custom<number | undefined>(
    (tui, theme, _keys, done) => {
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
            const recommendation = prompt.recommendation?.option === item.label ? prompt.recommendation : undefined;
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
                                : [{ mark: theme.fg("warning", theme.bold("◇")), text: tradeoffs.condition }]),
                            ],
                      note:
                        recommendation === undefined
                          ? undefined
                          : { heading: "Model recommendation", text: recommendation.rationale, symbol: "★" },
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
      if (signal?.aborted === true) queueMicrotask(cancel);
      let choicesVisible = false;
      return {
        ...selector,
        capturesViewportInput: true,
        render(width) {
          const height = Math.max(3, tui.terminal.rows - Math.max(4, Math.floor(tui.terminal.rows * 0.16)));
          choicesVisible = tui.terminal.rows >= 7 && width >= 12;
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
          } else if (matchesKey(input, NavigationKey.Escape) || matchesKey(input, NavigationKey.Cancel)) {
            cancel();
          }
        },
        dispose() {
          signal?.removeEventListener("abort", cancel);
        },
      };
    },
    {
      blocked: { kind: "permission", message: prompt.question },
    },
  );
}
