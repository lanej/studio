import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { create, clone, equals } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  assertTarget,
  receiptFor,
  renderSubmission,
  serveConversation,
} from "@lanej/copydesk/conversation";
import {
  ConversationSubmissionSchema,
  SessionDescriptionSchema,
  SessionIdentitySchema,
  SubmissionReceiptSchema,
  SubmissionState,
  type ConversationSubmission,
  type SessionIdentity,
  type SubmissionReceipt,
} from "@lanej/copydesk/conversation-protocol";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FooterStatus } from "../../components/status.ts";
import { loadConfig } from "../../config.ts";
import {
  isEntry,
  isMessageRole,
  PiEntryType,
  PiMessageRole,
} from "../../integrations/pi-contract.ts";

interface Pending {
  submission: ConversationSubmission;
  receipt: SubmissionReceipt;
  prompt: string;
  baseline?: string | null;
  observed: boolean;
}

/** One native input at a time. Transport admission and actual transcript evidence are separate. */
export function registerConversationApi(
  pi: ExtensionAPI,
  blocked: (ctx: ExtensionContext) => boolean,
): void {
  let ctx: ExtensionContext | undefined;
  let target: SessionIdentity | undefined;
  let endpoint: Awaited<ReturnType<typeof serveConversation>> | undefined;
  let active: Pending | undefined;
  let dialogs = 0;
  let epoch = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const records = new Map<string, Pending>();

  const idle = () =>
    ctx?.isIdle() === true &&
    !ctx.hasPendingMessages() &&
    dialogs === 0 &&
    !blocked(ctx) &&
    ctx.ui.getEditorText().trim() === "";
  const uncertain = (row: Pending, reason: string) => {
    row.receipt.state = SubmissionState.UNCERTAIN;
    row.receipt.reason = reason;
  };
  const pump = () => {
    if (active || !ctx || !target) {
      return;
    }

    try {
      if (!idle()) {
        return;
      }
    } catch {
      return;
    }
    const row = [...records.values()].find(
      ({ receipt }) => receipt.state === SubmissionState.QUEUED,
    );
    if (!row) {
      return;
    }

    // Set the active guard before invoking Pi; its before_agent_start hook may fire immediately.
    active = row;
    row.baseline = ctx.sessionManager.getLeafId();
    try {
      assertTarget(row.submission.target, target);
      if (
        realpathSync(ctx.cwd) !== target.project ||
        ctx.sessionManager.getSessionId() !== target.conversationId
      ) {
        throw new Error("The selected conversation changed");
      }

      pi.sendUserMessage(row.prompt, { expandPromptTemplates: false });
      // No blind retry if the native admission has not provided matching evidence.
      const generation = epoch;
      setTimeout(() => {
        if (epoch === generation && active === row && !row.observed) {
          uncertain(row, "Pi did not confirm admission; inspect the original conversation");
          active = undefined;
        }
      }, 5000).unref();
    } catch {
      uncertain(row, "Native admission outcome is unknown; inspect the original conversation");
      active = undefined;
    }
  };

  const close = async () => {
    epoch++;
    clearInterval(timer);
    timer = undefined;
    ctx?.ui.setStatus(FooterStatus.Copydesk, undefined);
    ctx = undefined;
    target = undefined;
    dialogs = 0;
    active = undefined;
    records.clear();
    const previous = endpoint;
    endpoint = undefined;
    await previous?.close();
  };

  const initialize = async (context: ExtensionContext) => {
    const closing = close();
    const generation = epoch;
    await closing;
    try {
      if (
        !(await loadConfig()).integrations.conversationApi.enabled ||
        context.mode !== "tui" ||
        generation !== epoch
      ) {
        return;
      }

      ctx = context;
      const identity = create(SessionIdentitySchema, {
        provider: "indie",
        project: realpathSync(context.cwd),
        conversationId: context.sessionManager.getSessionId(),
        generation: randomUUID(),
      });
      target = identity;
      // The receiving process reports its own terminal context. It is a hint,
      // not a destination address or a requirement for the Connect endpoint.
      const zellijSession = process.env["ZELLIJ_SESSION_NAME"];
      const zellijPane =
        /^(?:terminal_)?(\d+)$/u.exec(process.env["ZELLIJ_PANE_ID"] ?? "")?.[1] ?? "";
      const zellij =
        zellijSession !== undefined && zellijSession !== ""
          ? { session: zellijSession, pane: zellijPane }
          : undefined;
      const candidate = await serveConversation({
        describe: () =>
          create(SessionDescriptionSchema, {
            identity,
            title: context.sessionManager.getSessionName() ?? "",
            available: target === identity && ctx !== undefined,
            ...(zellij ? { zellij } : {}),
          }),
        submit: (submission) => {
          if (target !== identity || epoch !== generation) {
            throw new ConnectError("Conversation activation ended", Code.FailedPrecondition);
          }

          const existing = records.get(submission.requestId);
          if (existing) {
            if (!equals(ConversationSubmissionSchema, existing.submission, submission)) {
              throw new ConnectError("Request ID reused with different input", Code.AlreadyExists);
            }

            return clone(SubmissionReceiptSchema, existing.receipt);
          }

          if (records.size >= 256) {
            throw new ConnectError("Conversation receipt capacity reached", Code.ResourceExhausted);
          }

          const retained = clone(ConversationSubmissionSchema, submission);
          const receipt = receiptFor(
            retained,
            SubmissionState.QUEUED,
            "Waiting for the conversation to accept input",
          );
          records.set(retained.requestId, {
            submission: retained,
            receipt,
            prompt: renderSubmission(retained),
            observed: false,
          });
          queueMicrotask(pump);
          return clone(SubmissionReceiptSchema, receipt);
        },
        receipt: (requestId) => {
          if (target !== identity || epoch !== generation) {
            throw new ConnectError("Conversation activation ended", Code.FailedPrecondition);
          }

          const row = records.get(requestId);
          if (!row) {
            throw new ConnectError("No receipt for this request in this activation", Code.NotFound);
          }

          return clone(SubmissionReceiptSchema, row.receipt);
        },
      });
      if (epoch !== generation) {
        await candidate.close();
        return;
      }

      endpoint = candidate;
      let attached: boolean | undefined;
      const updateStatus = () => {
        const current = candidate.editorAttached();
        if (current === attached) {
          return;
        }

        attached = current;
        context.ui.setStatus(FooterStatus.Copydesk, current ? "connected" : "waiting");
      };
      updateStatus();
      timer = setInterval(() => {
        updateStatus();
        pump();
      }, 500);
      timer.unref();
    } catch (error) {
      context.ui.notify(
        `Conversation API unavailable: ${error instanceof Error ? error.message : String(error)}`,
        "warning",
      );
    }
  };

  pi.on("session_start", (_event, context) => initialize(context));
  pi.on("session_tree", (_event, context) => initialize(context));
  pi.on("session_shutdown", close);
  pi.on("ui_prompt_start", () => {
    dialogs++;
  });
  pi.on("ui_prompt_end", () => {
    dialogs = Math.max(0, dialogs - 1);
  });
  pi.on("session_before_switch", () => (active ? { cancel: true } : undefined));
  pi.on("session_before_fork", () => (active ? { cancel: true } : undefined));
  pi.on("session_before_tree", () => (active ? { cancel: true } : undefined));
  pi.on("before_agent_start", (event, context) => {
    if (event.messageType !== "user" || !event.prompt.startsWith("Copydesk submission ")) {
      return;
    }

    if (!active || event.prompt !== active.prompt) {
      context.abort();
      return;
    }

    if (
      ctx?.sessionManager.getSessionId() !== context.sessionManager.getSessionId() ||
      !target ||
      target.conversationId !== context.sessionManager.getSessionId() ||
      dialogs > 0
    ) {
      uncertain(active, "Native admission no longer matches the authorized activation");
      active = undefined;
      context.abort();
      return;
    }

    active.observed = true;
    active.receipt.state = SubmissionState.AWAITING;
    active.receipt.reason = "";
  });
  pi.on("agent_settled", (event, context) => {
    const row = active;
    if (row?.observed !== true) {
      return;
    }

    active = undefined;
    // Require a matching native user entry and a later, successful assistant entry in the same run.
    const branch = context.sessionManager.getBranch();
    const start =
      row.baseline === null ? 0 : branch.findIndex((entry) => entry.id === row.baseline) + 1;
    let observed = false;
    let answer: string | undefined;
    if (start > 0 || row.baseline === null) {
      for (const entry of branch.slice(start)) {
        if (!isEntry(entry, PiEntryType.Message)) {
          continue;
        }

        if (isMessageRole(entry.message, PiMessageRole.User)) {
          const text =
            typeof entry.message.content === "string"
              ? entry.message.content
              : entry.message.content
                  .map((part) => (part.type === "text" ? part.text : ""))
                  .join("");
          if (text !== row.prompt) {
            break;
          }

          observed = true;
        }

        if (
          observed &&
          isMessageRole(entry.message, PiMessageRole.Assistant) &&
          entry.message.stopReason === "stop" &&
          entry.message.content.some((part) => part.type === "text" && part.text.trim() !== "")
        ) {
          answer = entry.id;
        }
      }
    }

    if (event.aborted || answer === undefined || answer === "") {
      uncertain(row, "Conversation settled without a correlated final answer");
    } else {
      row.receipt.state = SubmissionState.ANSWERED;
      row.receipt.responseId = answer;
    }

    queueMicrotask(pump);
  });
}
