import { AgentRole } from "../config.ts";

export function requireResearchDiscovery(
  role: AgentRole.Explorer | AgentRole.Reviewer,
  purpose: "research" | undefined,
  selected: string | undefined,
): string | undefined {
  if (purpose !== "research") {
    return undefined;
  }

  if (role !== AgentRole.Explorer) {
    throw new Error("Morris research requires the Explorer role");
  }

  if (selected === undefined) {
    throw new Error("Select a Morris discovery before delegating research");
  }

  return selected;
}

/** The child sees only this question and the committed snapshot, not parent dialogue. */
export function researchAssignment(question: string, source: string): string {
  return [
    "Morris independent research — resolve one factual question, not an operator decision.",
    `Question: ${question}`,
    `Committed source revision: ${source}`,
    "Inspect only the supplied committed-snapshot tools. They do not expose local uncommitted changes, private records, the web, or writable experiments.",
    "Try to falsify the most plausible explanation; check whether existing behavior already addresses the problem.",
    "Return four short sections: Finding; Evidence (exact repository path and line numbers for material claims); Counterevidence or unresolved uncertainty; Implication for the next Morris decision.",
    "Explicitly state when the committed snapshot cannot answer the question. Never claim to have observed inaccessible data or to have obtained operator approval.",
    "Keep the report concise. Do not reproduce the dialogue, invent source references, or create implementation tasks.",
  ].join("\n\n");
}

export function researchResponse(
  question: string,
  source: string,
  response: string,
  bindingChanged: boolean,
): string {
  const cap = 6_000;
  const truncated = response.length > cap;

  return [
    `Morris delegated research · committed revision ${source}`,
    `Question: ${question}`,
    bindingChanged
      ? "Warning: the selected discovery changed during research. Do not apply this result to the current discovery; return to the original saved discovery before incorporating it."
      : "Independent Explorer report: verify its source references before promoting findings to accepted knowledge. It does not resolve operator decisions.",
    response.slice(0, cap),
    ...(truncated
      ? ["[Research response truncated; retained child session contains the full report.]"]
      : []),
  ].join("\n\n");
}
