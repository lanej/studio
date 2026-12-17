import { readFile } from "node:fs/promises";

export const frozenDiscoveryTurn = "studio:socrates-frozen";

export async function socratesGuidance(markdown = false): Promise<string> {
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
      .replaceAll("`$socrates", "`/morris")
      .replaceAll("`/socrates`", "`/morris`");
    const instructions = markdown
      ? host
          .replace("with `draft_socrates_specification`", "in spec.md and validate it")
          .replace("with `draft_implementation_plan`", "in plan.md and validate it")
          .replace("Use `draft_socrates_specification` to incorporate", "Edit spec.md to incorporate") +
        "\n\n" +
        markdownGuide
      : host;
    return [dialogue, dataChangePlanning, instructions].join("\n\n");
  } catch (cause) {
    throw new Error("Cannot load the shared dialogue procedure for Morris from the installed Indie package", { cause });
  }
}

const markdownGuide = `Markdown is the source. Write each file with a # title, introductory paragraph and blank lines between blocks. Keep prose readable. Use one stable HTML anchor per entry, preserving it on rename. Never build records in scripts.

spec.md has ## Scope bullets, ## Requirements with ### Descriptive title <a id="r1"></a>, a must statement, then **Acceptance** on its own line and bullets of observable cases. Use r1, r2, etc. Under ## Decisions use ### Title <a id="d1"></a>, choice prose, **Why** rationale and **Uncertainty** remaining risk. Each bold field starts a separate paragraph with its value on the same line. **Basis** defaults to decided (also observed or assumed). **Status** defaults to resolved (also open, superseded or accepted-uncertainty). Retain superseded decisions and link successors with **Supersedes** D1. On the current delivery decision only, use **Pull requests** none, per-bead or selected. For selected use **Publish** [Task title](plan.md#task-key). For PRs use **Merge** manual or project-policy. List exact open questions as bullets under ## Blocking questions.

plan.md has ## Tasks with ### Title <a id="task-key"></a>, description, **Covers** [Readable obligation](spec.md#r1), optional **After** [Prerequisite title](#task-key), **Owns** comma-separated inline-code paths without trailing slashes, **Done when** observable outcome and **Verify** human-readable steps. Use separate paragraphs. Multiple links are comma-separated. Optional **Worker** overrides the configured worker using a capability and reasoning pair, e.g. standard high. **Hold** Yes defers a task.

After edits call validate_morris_documents with the current snapshot revisions for existing files. Fix errors in place. Validate spec.md alone before a plan exists. Submit only coverage and the new expectedRevision to draft_socrates_specification. Include domains and complete assessments on a new specification baseline. Saving never authorizes execution.`;
