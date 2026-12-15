import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { askDecision } from "../decision/panel.ts";
import { renderQuestionEvidence } from "./links.ts";
import type { SpecQuestion } from "./spec.ts";

export function askWithEvidence(
  ctx: ExtensionContext,
  prompt: Omit<SpecQuestion, "decisionId">,
  signal?: AbortSignal,
  workspace = false,
) {
  const annotations = (items: SpecQuestion["evidence"]) =>
    items?.map((item) => ({ text: renderQuestionEvidence(item, ctx.cwd), accent: !("observation" in item) }));
  return askDecision(
    ctx,
    {
      ...prompt,
      annotations: annotations(prompt.evidence),
      options: prompt.options.map((item) => ({ ...item, annotations: annotations(item.evidence) })),
    },
    signal,
    workspace,
  );
}
