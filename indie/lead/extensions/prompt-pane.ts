import {
  SettingsManager,
  getAgentDir,
  type CustomEditor,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type StudioConfig } from "../../config.ts";
import { integrationStatus, requireIntegration } from "../../integrations/availability.ts";
import { processFailure, run } from "../../process.ts";

/** Wait for the editor to close without suspending the lead terminal or timing out a long edit. */
async function editPromptInPane(
  zellij: string,
  layout: StudioConfig["integrations"]["zellij"]["promptPane"],
  editor: string[],
  cwd: string,
  text: string,
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "indie-prompt-"));
  try {
    const path = join(directory, "prompt.md");
    // Give the file its own final newline so the draft can itself end with blank lines.
    await writeFile(path, `${text}\n`, { mode: 0o600 });
    await run(
      zellij,
      [
        "action",
        "new-pane",
        ...(layout === "floating" ? ["--floating"] : []),
        "--name",
        "Indie prompt",
        "--blocking",
        "--close-on-exit",
        "--cwd",
        cwd,
        "--",
        ...editor,
        path,
      ],
      { cwd, timeout: 0 },
    );

    return (await readFile(path, "utf8"))
      .replace(/^\uFEFF/u, "")
      .replace(/\r\n/gu, "\n")
      .replace(/\n$/u, "");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Wrap Pi's existing action so user bindings, shortcut priority and the non-Zellij editor stay intact. */
export function bindPromptPane(
  ctx: ExtensionContext,
  prompt: CustomEditor,
  current: () => boolean,
) {
  const native = prompt.actionHandlers.get("app.editor.external");
  let editing = false;
  const open = async (initial = "") => {
    if (editing) {
      ctx.ui.notify("The prompt editor is already open.", "info");
      return;
    }

    editing = true;
    try {
      if (initial !== "") {
        ctx.ui.setEditorText(initial);
      }

      const original = ctx.ui.getEditorText();
      const session = process.env["ZELLIJ_SESSION_NAME"];
      if (session === undefined || session === "") {
        native?.();
        return;
      }

      const config = await loadConfig();
      const zellij = await integrationStatus(config, "zellij");
      if (!current()) {
        return;
      }

      if (!zellij.available) {
        native?.();
        return;
      }

      const command = config.integrations.neovim.enabled
        ? [await requireIntegration(config, "neovim")]
        : SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() })
            .getExternalEditorCommand()
            .trim()
            .split(/\s+/u);
      if (!current()) {
        return;
      }

      const edited = await editPromptInPane(
        zellij.executable,
        config.integrations.zellij.promptPane,
        command,
        ctx.cwd,
        original,
      );
      if (!current() || edited === original) {
        return;
      }

      const draft = ctx.ui.getEditorText();
      if (draft !== original) {
        const replace = await ctx.ui.confirm(
          "The prompt changed while editing",
          "Replace the current draft with the saved edit?",
        );
        if (!replace || !current() || ctx.ui.getEditorText() !== draft) {
          return;
        }
      }

      ctx.ui.setEditorText(edited);
    } finally {
      editing = false;
    }
  };
  const report = (error: unknown) => {
    if (current()) {
      ctx.ui.notify(`Could not edit prompt: ${processFailure(error).message}`, "warning");
    }
  };
  prompt.onAction("app.editor.external", () => {
    open().catch(report);
  });
  return (initial: string) => open(initial).catch(report);
}
