import assert from "node:assert/strict";
import { z } from "zod";
import {
  completionSchema,
  messageText,
  type Completion,
  type CompletionMessage,
} from "./pi-terminal-fixture.ts";

export { completionSchema, messageText };

export type CompletionRequest = Completion;

export const READ_TOOL = "read_planning_documents";
export const DRAFT_TOOL = "draft_specification";
export const RESUME_DRAFT = "Resume Morris discovery for the accepted Beads task.";
export const RESUME_ANSWER = "Resume Morris discovery using the recorded operator answer.";
export const REFRESH_SPEC = "Reassess Morris discovery against the refreshed Beads brief.";
export const KEEP_CHECKOUT = "Keep the checkout";

export const ARCHIVE = {
  id: "D1",
  decision: "Choose recovery behavior after an archive failure",
  question: "If the archive fails, what should happen to the checkout?",
  answer: KEEP_CHECKOUT,
  options: [
    {
      label: KEEP_CHECKOUT,
      description: "Retry in the same checkout",
      details:
        "Keeping the checkout preserves **the exact worktree** for a retry.\n\n" +
        "- Run `archive --retry` after the [retention check](https://example.com/retention).\n\n" +
        Array.from({ length: 32 }, (_, i) => `Recovery log entry ${String(i + 1)}`).join("\n"),
      evidence: [
        { label: "Recovery procedure", url: "https://github.com/fixture/repo/issues/7" },
        { label: "Fixture source", path: "README.md", line: 1 },
        { label: "Observed outcome", observation: "The retry fixture exited with status 7." },
      ],
    },
    { label: "Remove it", description: "Recover from the saved transcript" },
  ],
  context:
    "Publisher has confirmed the merge, and the transcript archive failed. See the [recovery log](https://example.com/recovery).",
  evidence: [{ label: "Archive report", url: "https://github.com/fixture/repo/issues/8" }],
};
export const RECEIPT = {
  id: "D2",
  decision: "Choose the operator receipt",
  question: "What receipt should the operator see?",
  answer: "Show the archived transcript path.",
  options: [],
  context: "The operator needs to know where to find the transcript.",
  evidence: [{ label: "Receipt instructions", url: "https://github.com/fixture/repo/issues/9" }],
};

type Exchange = typeof ARCHIVE | typeof RECEIPT;

type ToolCall = { name: string; arguments: object };

function ask(exchange: Exchange): ToolCall {
  return {
    name: "ask_user_question",
    arguments: {
      decisionId: exchange.id,
      question: exchange.question,
      options: exchange.options,
      context: exchange.context,
      evidence: exchange.evidence,
    },
  };
}

function decision(exchange: Exchange, open: boolean) {
  return {
    id: exchange.id,
    decision: exchange.decision,
    basis: open ? "observed" : "decided",
    evidence: open ? "Beads acceptance criteria" : exchange.answer,
    disposition: open ? "open" : "resolved",
    uncertainty: open ? "The missing choice changes the acceptance check" : "None",
  };
}

export function documentReadResult(messages: CompletionMessage[]): string | undefined {
  const last = messages.at(-1);
  if (last?.role !== "tool") {
    return undefined;
  }

  return messages
    .at(-2)
    ?.tool_calls?.some(
      (call) => call.id === last.tool_call_id && call.function.name === READ_TOOL,
    ) === true
    ? messageText(last)
    : undefined;
}

export function documentRevision(result: string, kind: string): string | undefined {
  const documents = z
    .array(z.object({ ref: z.object({ kind: z.string() }), revision: z.string().min(1) }))
    .parse(JSON.parse(result))
    .filter((document) => document.ref.kind === kind);
  assert(documents.length <= 1, JSON.stringify(documents));
  return documents[0]?.revision;
}

function draft(resolved: Exchange[], pending?: Exchange): ToolCall {
  const evidence = {
    "problem-first": "A failed archive can leave the operator without a recoverable checkout.",
    interpretation: "R1 treats preservation of handoff evidence as the desired outcome.",
    clarity: "D1 distinguishes keeping the existing checkout from recovering from a transcript.",
    scope: "The exercise covers a disposable Beads checkout and its archive.",
    context: "The archive follows merge confirmation and precedes checkout cleanup.",
    parsimony: "The handoff can use the existing checkout and archive.",
    success: "The operator can recover the handoff evidence required by R1.",
    verification: "R1 requires inspecting the Beads graph after the handoff.",
    constraints: "The handoff check uses a disposable checkout.",
    stakeholders: "The operator needs access to the retained evidence.",
    risk: "Archive failure is the recovery case exercised by D1.",
    "execution-readiness":
      pending?.question ?? "The work can proceed with the recorded recovery decision.",
    harmony: "D1's recovery path preserves the evidence required by R1.",
  };

  return {
    name: DRAFT_TOOL,
    arguments: {
      objective: "Verify the native lead handoff",
      scope: ["Disposable Beads checkout"],
      requirements: [
        {
          id: "R1",
          outcome: "The handoff MUST preserve approval evidence.",
          acceptance:
            "After approval, the parent bead and both children carry the same plan digest.",
        },
      ],
      decisions: [
        ...resolved.map((exchange) => decision(exchange, false)),
        ...(pending === undefined ? [] : [decision(pending, true)]),
      ],
      blockingQuestions: pending === undefined ? [] : [pending.question],
      coverage: {
        domains: [],
        assessments: Object.entries(evidence).map(([propertyId, reason]) => ({
          propertyId,
          status:
            propertyId === "execution-readiness" && pending !== undefined ? "open" : "satisfied",
          reason,
        })),
      },
    },
  };
}

function userTurn(text: string, prompt: string, history: string[]): ToolCall | undefined {
  if (text.startsWith("Begin Morris discovery")) {
    return prompt.includes("Native Pi socrates-ready") ? draft([ARCHIVE]) : draft([], ARCHIVE);
  }

  if (text === RESUME_DRAFT) {
    return ask(ARCHIVE);
  }

  if (text === RESUME_ANSWER) {
    assert(prompt.includes(`Operator answer · ${ARCHIVE.answer}`), prompt);

    return history.filter((item) => item === RESUME_ANSWER).length === 1
      ? undefined
      : draft([ARCHIVE], RECEIPT);
  }

  if (text.startsWith(REFRESH_SPEC)) {
    assert(prompt.includes("Verify the revised Morris receipt"), prompt);
    return draft([ARCHIVE], RECEIPT);
  }

  return undefined;
}

function toolTurn(text: string, history: string[]): ToolCall | undefined {
  if (text === `Operator answer for ${RECEIPT.id}: ${RECEIPT.answer}`) {
    return draft([ARCHIVE, RECEIPT]);
  }

  if (
    (text.startsWith("Draft saved. Resolve") ||
      (text.startsWith("Draft saved.") && text.includes("Open item:"))) &&
    history.includes(RESUME_DRAFT)
  ) {
    return ask(RECEIPT);
  }

  return undefined;
}

export function specificationTool(request: CompletionRequest): ToolCall | undefined {
  const prompt = request.messages
    .filter((message) => message.role === "system")
    .map(messageText)
    .join("\n");
  if (!prompt.includes("Discovery mode. Wait for operator freeze before drafting tasks.")) {
    return undefined;
  }

  const names = new Set(request.tools?.map((tool) => tool.function.name));
  assert(names.has(DRAFT_TOOL) && names.has("ask_user_question"), JSON.stringify([...names]));
  assert(!names.has("draft_plan") && !names.has("task_submit_result"), JSON.stringify([...names]));
  assert(
    ["Harmony", "Parsimony", "Readiness gate"].every((rule) => prompt.includes(rule)),
    prompt,
  );

  const reading = documentReadResult(request.messages);
  const messages = reading === undefined ? request.messages : request.messages.slice(0, -2);
  const last = messages.at(-1);
  if (last === undefined) {
    return undefined;
  }

  const history = messages.filter((message) => message.role === "user").map(messageText);
  const candidate =
    last.role === "user"
      ? userTurn(messageText(last), prompt, history)
      : last.role === "tool"
        ? toolTurn(messageText(last), history)
        : undefined;
  if (candidate?.name !== DRAFT_TOOL) {
    return candidate;
  }

  assert(names.has(READ_TOOL));
  if (reading === undefined) {
    return { name: READ_TOOL, arguments: {} };
  }

  return {
    ...candidate,
    arguments: {
      ...candidate.arguments,
      expectedRevision: documentRevision(reading, "specification"),
    },
  };
}
