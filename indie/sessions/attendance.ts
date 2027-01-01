import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { AttendanceLabel, FooterStatus } from "../components/status.ts";
import { askTool } from "../decision/tool.ts";
import { isEntry, PiEntryType } from "../integrations/pi-contract.ts";

const attendanceEntry = "studio:attendance";
const modeSchema = z.enum(["attended", "unattended"]);

type Mode = z.infer<typeof modeSchema>;

const labels = {
  attended: AttendanceLabel.Attended,
  unattended: AttendanceLabel.Unattended,
} satisfies Record<Mode, string>;
const promptDenied = "Interactive prompts require Attended mode. Retain the blocker and pause.";
const guidance: Record<Mode, string> = {
  attended: "Attendance is Attended. The operator is available for questions and guidance.",
  unattended:
    "Attendance is Unattended. Continue within the current request. Do not solicit user interaction. If a consequential decision, permission, or approval is required, record the blocker and stop the affected work until the operator returns. Existing approval and permission boundaries still apply.",
};

function mode(ctx: ExtensionContext): Mode {
  const entry = ctx.sessionManager
    .getBranch()
    .findLast((item) => isEntry(item, PiEntryType.Custom) && item.customType === attendanceEntry);

  return entry?.type === PiEntryType.Custom
    ? (modeSchema.safeParse(entry.data).data ?? "attended")
    : "attended";
}

export const isUnattended = (ctx: ExtensionContext): boolean => mode(ctx) === "unattended";

export function requireAttendedBash(ctx: ExtensionContext): void {
  if (!isUnattended(ctx)) {
    return;
  }

  const message = "Switch to Attended before running a shell command.";
  ctx.ui.notify(message, "warning");
  const refusal = new Error(message);
  delete refusal.stack;
  throw refusal;
}

function guardPrompt<Args extends unknown[], Result>(
  ctx: ExtensionContext,
  prompt: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  return async (...args) => {
    if (isUnattended(ctx)) {
      throw new Error(promptDenied);
    }

    return prompt(...args);
  };
}

export function registerAttendance(pi: ExtensionAPI): void {
  const wrapped = new WeakSet<ExtensionUIContext>();
  let promptOpen = false;
  const update = (ctx: ExtensionContext) => {
    const ui = ctx.ui;
    if (ctx.hasUI && !wrapped.has(ui)) {
      ui.select = guardPrompt(ctx, ui.select.bind(ui));
      ui.confirm = guardPrompt(ctx, ui.confirm.bind(ui));
      ui.input = guardPrompt(ctx, ui.input.bind(ui));
      ui.editor = guardPrompt(ctx, ui.editor.bind(ui));
      const custom = ui.custom.bind(ui);
      ui.custom = (...args) => {
        if (isUnattended(ctx)) {
          return Promise.reject(new Error(promptDenied));
        }

        return custom(...args);
      };
      wrapped.add(ui);
    }

    ui.setStatus(FooterStatus.Attendance, labels[mode(ctx)]);
  };

  pi.on("session_start", (_event, ctx) => {
    update(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    update(ctx);
  });
  pi.on("ui_prompt_start", () => {
    promptOpen = true;
  });
  pi.on("ui_prompt_end", () => {
    promptOpen = false;
  });
  pi.on("before_agent_start", (event, ctx) => ({
    systemPrompt: `${event.systemPrompt}\n\n${guidance[mode(ctx)]}`,
  }));
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === askTool && isUnattended(ctx)) {
      return {
        block: true,
        terminate: true,
        reason:
          "Decision requires an operator. The question is retained in the tool call. Switch to Attended before answering.",
      };
    }

    return undefined;
  });
  pi.on("input", (event, ctx) => {
    if (event.source !== "extension" && isUnattended(ctx)) {
      ctx.ui.notify(
        "Switch to Attended to interact, or use /attendance unattended followed by a new task.",
        "warning",
      );
      return { action: "handled" };
    }

    return undefined;
  });
  pi.on("user_bash", (_event, ctx) => {
    requireAttendedBash(ctx);
  });

  pi.registerCommand("attendance", {
    description:
      "Set attended or unattended mode. Add a task after unattended to start it in this session.",
    handler(argument, ctx) {
      const [choice = "", ...words] = argument.trim().split(/\s+/u);
      if (choice === "") {
        ctx.ui.notify(`Attendance is ${labels[mode(ctx)]}`, "info");
        return Promise.resolve();
      }

      const next = modeSchema.parse(choice);
      if (next === "unattended" && promptOpen) {
        throw new Error("Close the current prompt before going Unattended.");
      }

      if (words.length > 0 && (next !== "unattended" || !ctx.isIdle())) {
        throw new Error("Start a new unattended task after the current turn settles.");
      }

      pi.appendEntry(attendanceEntry, next);
      update(ctx);
      if (words.length > 0) {
        pi.sendUserMessage(argument.trim().slice(choice.length).trim());
      } else if (!ctx.isIdle()) {
        pi.sendMessage(
          { customType: attendanceEntry, content: guidance[next], display: false },
          { deliverAs: "steer" },
        );
      }

      return Promise.resolve();
    },
  });
}
