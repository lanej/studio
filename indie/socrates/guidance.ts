import { readFile } from "node:fs/promises";

export const frozenDiscoveryTurn = "studio:socrates-frozen";

export async function socratesGuidance(): Promise<string> {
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
    return [dialogue, dataChangePlanning, host].join("\n\n");
  } catch (cause) {
    throw new Error("Cannot load the shared dialogue procedure for Morris from the installed Indie package", { cause });
  }
}
