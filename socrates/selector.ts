import { getMarkdownTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSelector } from "@lanej/pi-components";
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { framePaneRows, paintPaneLine } from "../floating-pane.ts";
import { NavigationKey } from "../runtime.ts";
import type { QuestionEvidence } from "./evidence.ts";
import { questionLinks, renderQuestionEvidence } from "./links.ts";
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
          ...prompt.options.map((item) => ({
            ...item,
            comparison:
              item.tradeoffs === undefined
                ? undefined
                : {
                    heading: "**Trade-offs**",
                    points: [
                      `**↑** ${item.tradeoffs.benefit}`,
                      `**↓** ${item.tradeoffs.cost}`,
                      ...(item.tradeoffs.condition === undefined ? [] : [`**◇** ${item.tradeoffs.condition}`]),
                    ],
                  },
            annotations: annotations(item.evidence),
          })),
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
        render(width) {
          const height = Math.min(11, Math.max(5, Math.floor(tui.terminal.rows / 3)));
          choicesVisible = tui.terminal.rows >= 7 && width >= 12;
          const inner = Math.max(1, width - 4);
          const context =
            !choicesVisible || prompt.context === undefined
              ? []
              : wrapTextWithAnsi(theme.fg("muted", questionLinks(prompt.context)), inner);
          const contextHeight = Math.min(context.length, 2, height - 5);
          const visibleContext = context.slice(0, contextHeight);
          if (contextHeight > 0 && context.length > contextHeight) {
            visibleContext[contextHeight - 1] = truncateToWidth(
              `${visibleContext[contextHeight - 1] ?? ""} …`,
              inner,
              "…",
            );
          }
          choiceHeight = height - 2 - visibleContext.length;
          const body = choicesVisible ? [...visibleContext, ...selector.render(inner)] : ["Resize · Esc cancel"];
          return framePaneRows({
            body: body.slice(0, Math.max(0, height - 2)),
            width,
            border: (line) => theme.fg("border", line),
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
    { blocked: { kind: "permission", message: prompt.question } },
  );
}
