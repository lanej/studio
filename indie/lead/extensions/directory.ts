import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { constants } from "node:fs";
import { access, mkdir, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { processFailure } from "../../process.ts";
import { PiMode, piModeSchema } from "../../integrations/pi-contract.ts";

async function destination(argument: string, cwd: string): Promise<string> {
  let path = argument.trim();
  if (
    (path.startsWith('"') && path.endsWith('"')) ||
    (path.startsWith("'") && path.endsWith("'"))
  ) {
    path = path.slice(1, -1);
  }

  if (path === "" || path === "~") {
    path = homedir();
  } else if (path.startsWith("~/")) {
    path = join(homedir(), path.slice(2));
  }

  const target = await realpath(isAbsolute(path) ? path : resolve(cwd, path));
  if (!(await stat(target)).isDirectory()) {
    throw new Error(`Not a directory: ${target}`);
  }

  await access(target, constants.R_OK | constants.X_OK);
  return target;
}

function imageReadId(entry: SessionEntry): string | undefined {
  if (
    entry.type === "message" &&
    entry.message.role === "toolResult" &&
    entry.message.toolName.toLowerCase() === "read" &&
    entry.message.content.some((block) => block.type === "text" && block.text.includes("!["))
  ) {
    return entry.message.toolCallId;
  }

  return undefined;
}

export function registerDirectory(pi: ExtensionAPI, hasChildWork: (sessionId: string) => boolean) {
  const inherited = new Map<string, string | null>();
  const waiting = new Set<() => void>();
  let boundDirectory: string | undefined;
  const readDirectory = (
    toolCallId: string,
    cwd: string,
    invalidate?: () => void,
  ): string | undefined => {
    // A resumed terminal can paint before session_start has loaded the copied read origins.
    if (cwd !== boundDirectory) {
      if (invalidate !== undefined) {
        waiting.add(invalidate);
      }

      return undefined;
    }

    const origin = inherited.get(toolCallId);
    return origin === null ? undefined : (origin ?? cwd);
  };
  pi.on("session_start", (_event, { sessionManager }) => {
    inherited.clear();
    let crossedDirectory = false;
    const retained =
      sessionManager.getHeader()?.parentSession === undefined
        ? []
        : sessionManager.getEntries().reverse();
    for (const entry of retained) {
      if (entry.type === "custom_message" && entry.customType === "studio:directory") {
        crossedDirectory = true;
      }

      if (!crossedDirectory && !("studioReadCwd" in entry)) {
        continue;
      }

      const id = imageReadId(entry);
      if (id === undefined) {
        continue;
      }

      if ("studioReadCwd" in entry) {
        const origin = entry.studioReadCwd;
        inherited.set(id, typeof origin === "string" && isAbsolute(origin) ? origin : null);
      } else if (crossedDirectory) {
        // Legacy continuations copied reads without recording their execution directory.
        inherited.set(id, null);
      }
    }
    boundDirectory = sessionManager.getCwd();
    const ready = [...waiting];
    waiting.clear();
    for (const invalidate of ready) {
      invalidate();
    }
  });
  const blocked = (ctx: ExtensionCommandContext): string | undefined => {
    if (process.env["STUDIO_ATTEMPT"] !== undefined) {
      return "Managed tasks stay in their assigned checkout.";
    }

    if (piModeSchema.parse(ctx.mode) !== PiMode.Tui) {
      return "Use /cd in an interactive Pi terminal.";
    }

    if (ctx.sessionManager.getSessionFile() === undefined) {
      return "Directory switching requires a saved session; /cd is unavailable with --no-session.";
    }

    if (!ctx.isIdle() || ctx.hasPendingMessages()) {
      return "Wait for the conversation and queued messages to settle before changing directories.";
    }

    if (hasChildWork(ctx.sessionManager.getSessionId())) {
      return "Settle delegated work before changing directories.";
    }

    return undefined;
  };
  pi.registerCommand("cd", {
    description: "Change directory with the current conversation (default: home)",
    handler: async (argument, ctx) => {
      let reason = blocked(ctx);
      if (reason !== undefined) {
        ctx.ui.notify(reason, "warning");
        return;
      }

      let sessionFile: string;
      try {
        const target = await destination(argument, ctx.cwd);
        reason = blocked(ctx);
        if (reason !== undefined) {
          ctx.ui.notify(reason, "warning");
          return;
        }

        if (target === (await realpath(ctx.cwd))) {
          ctx.ui.notify(`Already in ${target}`, "info");
          return;
        }

        const parentSession = ctx.sessionManager.getSessionFile();
        const allocation = SessionManager.create(target, undefined, {
          ...(parentSession === undefined ? {} : { parentSession }),
        });
        const header = allocation.getHeader();
        const file = allocation.getSessionFile();
        if (header === null || file === undefined) {
          throw new Error("Pi did not allocate a session");
        }

        // Attach the origin to the copied entry, outside Pi's message and tool result.
        // This also survives native forks that retain a branch without its later /cd marker.
        const entries = ctx.sessionManager.getEntries().map((entry) => {
          const id = imageReadId(entry);

          return id === undefined
            ? entry
            : { ...entry, studioReadCwd: readDirectory(id, ctx.cwd) ?? null };
        });
        const manager = SessionManager.inMemory(target, undefined, [header, ...entries]);
        // Reopening a tree selects its last stored entry. Anchor the continuation
        // to the user's selected branch, which may precede newer abandoned work.
        const leaf = ctx.sessionManager.getLeafId();
        if (leaf === null) {
          manager.resetLeaf();
        } else {
          manager.branch(leaf);
        }

        if (ctx.model) {
          manager.appendModelChange(ctx.model.provider, ctx.model.id);
        }

        manager.appendThinkingLevelChange(pi.getThinkingLevel());
        manager.appendCustomMessageEntry(
          "studio:directory",
          `Working directory changed from ${ctx.cwd} to ${target}.`,
          false,
        );
        await mkdir(dirname(file), { recursive: true });
        await writeFile(
          file,
          `${[manager.getHeader(), ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
          { flag: "wx", mode: 0o600 },
        );
        sessionFile = file;
      } catch (error) {
        ctx.ui.notify(processFailure(error).message, "error");
        return;
      }
      const result = await ctx.switchSession(sessionFile, {
        withSession: (next) => {
          next.ui.notify(`Working directory: ${next.cwd}`, "info");
          return Promise.resolve();
        },
      });
      if (result.cancelled) {
        await unlink(sessionFile);
      }
    },
  });
  return readDirectory;
}
