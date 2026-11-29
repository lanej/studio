import { getMarkdownTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSelector } from "@lanej/pi-components";
import { matchesKey } from "@earendil-works/pi-tui";
import { attachedPaneHeight, framePaneRows, paintPaneLine } from "../floating-pane.ts";
import { NavigationKey } from "../runtime.ts";
import type { QuestionEvidence } from "./evidence.ts";
import { renderQuestionEvidence } from "./links.ts";
import type { SpecQuestion } from "./spec.ts";

export enum QuestionSelectionKind {
  Choice = "choice",
  Text = "text",
}

type QuestionSelection = { kind: QuestionSelectionKind.Choice; index: number } | { kind: QuestionSelectionKind.Text };

export async function chooseQuestion(
  ctx: ExtensionContext,
  prompt: SpecQuestion,
  signal?: AbortSignal,
): Promise<QuestionSelection | undefined> {
  if (signal?.aborted === true) return undefined;
  return ctx.ui.custom<QuestionSelection | undefined>(
    (tui, theme, _keys, done) => {
      const annotations = (items: QuestionEvidence[] | undefined) =>
        (items ?? []).map((item) => {
          const content = renderQuestionEvidence(item, ctx.cwd);
          return "observation" in item ? content : theme.fg("accent", content);
        });
      const cancel = () => {
        done(undefined);
      };
      let choiceHeight = 5;
      const selector = createSelector({
        title: prompt.question,
        context: prompt.context,
        annotations: annotations(prompt.evidence),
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
              annotations: annotations(item.evidence),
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
        onSelect(index) {
          done(
            index === undefined
              ? undefined
              : index < prompt.options.length
                ? { kind: QuestionSelectionKind.Choice, index }
                : { kind: QuestionSelectionKind.Text },
          );
        },
      });
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted === true) queueMicrotask(cancel);
      let choicesVisible = false;
      return {
        ...selector,
        capturesViewportInput: true,
        render(width) {
          const height = attachedPaneHeight(tui.terminal.rows);
          choicesVisible = tui.terminal.rows >= 7 && width >= 12;
          const inner = Math.max(1, width - 4);
          choiceHeight = height - 2;
          const body = choicesVisible ? selector.render(inner) : ["Resize · Esc cancel"];
          return framePaneRows({
            title: choicesVisible ? theme.bold("Socrates decision") : undefined,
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
