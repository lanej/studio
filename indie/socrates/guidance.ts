import { readFile } from "node:fs/promises";

export const frozenDiscoveryTurn = "studio:socrates-frozen";

export async function socratesGuidance(markdown = false, researchCall?: string): Promise<string> {
  try {
    const skill = new URL("../resources/socrates/", import.meta.url);
    const [entrypoint, procedure, dataChangePlanning, host] = await Promise.all([
      readFile(new URL("SKILL.md", skill), "utf8"),
      readFile(new URL("references/dialogue.txt", skill), "utf8"),
      readFile(new URL("references/data-change-planning.md", skill), "utf8"),
      readFile(new URL("./host.md", import.meta.url), "utf8"),
    ]);
    // Adapt the shared invocation examples without changing Socrates files, tool IDs or session paths.
    const dialogue = [entrypoint, procedure]
      .join("\n\n")
      .replace(/^name: socrates$/mu, "name: morris")
      .replaceAll("`$socrates", "`/morris")
      .replaceAll("`/socrates`", "`/morris`")
      .replaceAll("socrates_research_workspace", "morris_research_workspace")
      .replaceAll("Socrates", "Morris");
    const instructions = markdown
      ? host
          .replace(
            "with `draft_specification` or with `update_specification` and its add-question operation",
            "in spec.md and validate it",
          )
          .replace("with `draft_plan`", "in plan.md and validate it")
          .replace(
            "Use `update_specification` to incorporate a substantive correction or recorded answer into an existing structured draft. Address requirements and decisions by their stable IDs. Use `draft_specification` for the initial draft, a deliberate replacement, or a coverage-only review.",
            "Edit spec.md to incorporate a substantive correction or recorded answer. Use `draft_specification` for coverage-only review.",
          )
          .replace(" Use `update_plan` for changes to existing tasks.", "") +
        "\n\n" +
        markdownGuide
      : host;
    const guidance = [dialogue, dataChangePlanning, instructions].join("\n\n");
    if (researchCall === undefined) {
      return guidance;
    }

    // The shared skill and the host each include a generic delegation example.
    return guidance
      .replace(
        'call `spawn_agent` with `role: "explorer"`, `purpose: "research"`, and one self-contained `brief`',
        researchCall,
      )
      .replace(
        'call `spawn_agent` with `{role:"explorer",purpose:"research",brief:"one self-contained question"}`',
        researchCall,
      );
  } catch (cause) {
    throw new Error(
      "Cannot load the shared dialogue procedure for Morris from the installed Indie package",
      { cause },
    );
  }
}

const markdownGuide = `Markdown is the source. Write each file with a # title, introductory paragraph and blank lines between blocks. Keep prose readable. Use unique plain-text headings without HTML. Use GitHub heading links and update them on rename. Never build records in scripts.

spec.md has ## Scope bullets, ## Requirements with ### Reject unauthorized changes, a must statement, then **Acceptance** on its own line and bullets of observable cases. Studio assigns R1, R2 and D1, D2 in document order. Append decisions in order. Under ## Decisions use ### Title, choice prose, **Why** rationale and **Uncertainty** remaining risk. Each bold field starts a separate paragraph with its value on the same line. **Basis** defaults to decided (also observed or assumed). **Status** defaults to resolved (also open, superseded or accepted-uncertainty). Retain superseded decisions and link successors with **Supersedes** [Keep verification local](#keep-verification-local). On the current delivery decision only, use **Pull requests** none, per-bead or selected. For selected use **Publish** [Check grants](plan.md#check-grants). For PRs use **Merge** manual or project-policy. List exact open questions as bullets under ## Blocking questions.

plan.md has ## Tasks with ### Title, description, **Covers** [Reject unauthorized changes](spec.md#reject-unauthorized-changes), optional **After** [Check grants](#check-grants), **Owns** comma-separated inline-code paths without trailing slashes, **Done when** observable outcome and **Verify** human-readable steps. Use separate paragraphs. Multiple links are comma-separated. Optional **Worker** overrides the configured worker using a capability and reasoning pair, e.g. standard high. **Hold** Yes defers a task.

After edits call validate_morris_documents with the current snapshot revisions for existing files. Fix errors in place. Validate spec.md alone before a plan exists. Submit only coverage and the new expectedRevision to draft_specification. Include domains and complete assessments on a new specification baseline. Saving never authorizes execution.`;
