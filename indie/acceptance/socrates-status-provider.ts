import assert from "node:assert/strict";
import {
  complete,
  completionSchema,
  messageText,
  tool,
  type Completion,
  type CompletionMessage,
} from "./pi-terminal-fixture.ts";
import { documentReadResult, documentRevision, READ_TOOL } from "./socrates_fixture.ts";
import { continueDiscovery as automaticContinue } from "../discovery/interrogation-continuation.ts";
import type { seedSocrates } from "./socrates-status-fixture.ts";
import { workerPrompt, workerReply } from "./worker_sidebar.ts";

export const resumeSentence =
  "The same property evidence feeds both the sidebar and its revision history before the two results are compared.";
export const reviewSentence =
  "Changing one requirement should update the assessments that depend on it and preserve the evidence for the other properties.";
export const linkedSentence =
  "The handoff check can start once the lead sidebar is complete and its linked dependency has closed.";
export const breakdownPrompt = "Draft the four tasks while we settle the remaining questions.";
export const resolvePrompt =
  "Check that revising R1 updates the affected evidence. Keep all four beads local.";
export const reviewReady =
  "The specification is ready to freeze. Review the four beads and their dependencies before handoff.";
export const ownershipPrompt =
  "Let's settle who owns assessment freshness when an operator edits a requirement.";
export const ownershipQuestion =
  "Which component owns assessment freshness after a requirement changes?";
export const ownershipAnswer = "The discovery store";
export const ownershipCriterion =
  "After a requirement changes, reopening the sidebar shows the revised evidence recorded by the discovery store.";
export const csvContext = "Preview and Apply both need CSV diagnostics.";
export const csvQuestion = "Which component should validate the inventory CSV?";
export const csvOwner = "Shared validator";
export const csvAlternative = "Separate validators with independently maintained rules";
export const csvRationale = "Preview can stay read-only while Apply tightens its checks.";
export const csvRationaleMarkdown = csvRationale.replace("read-only", "**read-only**");
export const csvDiagram = "Warehouse CSV import";
export const csvBrief =
  "Plan a read-only warehouse CSV preview. Invalid or changed input must block Apply. Keep the work local.";
export const csvComplete = `${csvBrief} Preview and Apply must share one validator.`;
export const csvAcceptance =
  "Preview and Apply report the same row errors. An invalid or changed CSV writes zero rows.";
export const csvFinished = "The CSV import specification is frozen.";
export const csvAction = "Choose the validation owner.";
const draftTool = "draft_specification";
const planTool = "draft_plan";

const csvPlan = {
  summary: "Add warehouse CSV preflight",
  tasks: [
    {
      key: "validate",
      title: "Share CSV validation",
      description: "Return common row diagnostics.",
      acceptance: "Both entrypoints return identical row errors.",
      requirements: ["R1"],
    },
    {
      key: "preview",
      title: "Show import preview",
      description: "Show changes without writing.",
      acceptance: "Preview reports changes and writes zero rows.",
      requirements: ["R1"],
      blockedBy: ["validate"],
    },
    {
      key: "apply",
      title: "Guard Apply",
      description: "Check that input matches the preview.",
      acceptance: "Invalid or changed input writes zero rows.",
      requirements: ["R1"],
      blockedBy: ["validate"],
    },
    {
      key: "verify",
      title: "Verify the import",
      description: "Exercise both entrypoints.",
      acceptance: csvAcceptance,
      requirements: ["R1"],
      blockedBy: ["preview", "apply"],
    },
  ],
};

type Seed = Awaited<ReturnType<typeof seedSocrates>>;

function gate() {
  let release = () => {};
  let reached = false;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });

  return {
    get reached() {
      return reached;
    },
    async wait(): Promise<void> {
      reached = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          waiting,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(new Error("Native observation was not released"));
            }, 20_000);
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    },
    release,
  };
}

type Delta =
  | { role: string; content: string }
  | {
      role: string;
      tool_calls: {
        index: number;
        id: string;
        type: string;
        function: { name: string; arguments: string };
      }[];
    };

const reply = (content: string): Delta => ({ role: "assistant", content });

function candidate(
  request: Completion,
  id: string,
  name: string,
  draft: object,
  creating = false,
): Delta {
  const reading = documentReadResult(request.messages);
  if (reading === undefined) {
    return tool(READ_TOOL, {}, `read-${id}`);
  }

  const kind = name === draftTool ? "specification" : "plan";
  const revision = documentRevision(reading, kind);
  if (creating) {
    assert.equal(revision, undefined, `The new ${kind} document already exists`);
    return tool(name, draft, id);
  }

  assert(revision !== undefined, `The seeded ${kind} document disappeared`);
  return tool(name, { ...draft, expectedRevision: revision }, id);
}

export function socratesProvider(beadsProject: string, guidance: string) {
  let seed: Seed | undefined;
  const linked: Seed["beads"] = {};
  const requests: Completion[] = [];
  const reads: string[] = [];
  const errors: unknown[] = [];
  const answer = gate();
  const reassessment = gate();
  const ownershipDiagram = gate();
  const csvDiagramPainted = gate();
  const csvRecap = gate();

  async function csvTurn(
    request: Completion,
    last: CompletionMessage,
    draft: Seed["readyDraft"],
  ): Promise<Delta> {
    const text = messageText(last);
    const call = last.tool_call_id;
    const automatic = text.startsWith(automaticContinue);
    if ((last.role === "user" && !automatic) || call === "csv-question") {
      if (text.startsWith("The operator froze")) {
        return reply(csvFinished);
      }

      assert(
        !text.startsWith("Resume Morris discovery") || text.includes("recorded operator answer"),
        "The saved CSV question must reopen before the model resumes",
      );
      if (call === "csv-question" && text.startsWith("Question remains open")) {
        return reply("The CSV question is still open.");
      }

      const pending = text === csvBrief;
      const resumed = text.includes("Resume Morris discovery using the recorded operator answer.");
      if (resumed) {
        assert(
          request.messages.map(messageText).join("\n").includes(`Operator answer · ${csvOwner}`),
        );
      } else if (call === "csv-question") {
        assert.equal(text, `Operator answer for D1: ${csvOwner}`);
      } else {
        assert([csvBrief, csvComplete].includes(text), text);
      }

      const decisions = [
        {
          id: "D1",
          decision: pending ? "Pick the validation owner" : "Use one shared validator",
          basis: pending ? "observed" : "decided",
          evidence: [csvBrief, csvComplete].includes(text) ? text : csvOwner,
          disposition: pending ? "open" : "resolved",
          uncertainty: pending ? csvQuestion : "None",
        },
        {
          id: "D2",
          decision: "Keep the proposal local.",
          basis: "decided",
          evidence: csvBrief,
          disposition: "resolved",
          uncertainty: "None",
        },
      ];
      const assessments = draft.coverage.assessments.map(({ propertyId }) => {
        if (pending && propertyId === "scope") {
          return {
            propertyId,
            status: "open",
            nextAction: csvAction,
            reason: "Choose where the entrypoints share validation.",
          };
        }

        if (pending && propertyId === "risk") {
          return {
            propertyId,
            status: "partial",
            nextAction: csvAction,
            reason: "Separate validators could disagree on row errors.",
          };
        }

        if (pending && ["verification", "harmony"].includes(propertyId)) {
          return { propertyId, status: "partial", reason: "Check identical row errors." };
        }

        return {
          propertyId,
          status: "satisfied",
          reason: "The brief and `R1` define **read-only preview** and guarded apply.",
        };
      });

      return candidate(
        request,
        pending ? "csv-open" : "csv-settle",
        draftTool,
        {
          objective: "Let operators review inventory changes.",
          scope: ["Preview and guarded Apply for warehouse CSV files."],
          requirements: [
            {
              id: "R1",
              outcome:
                "The import MUST preview changes without writing and MUST apply only the reviewed CSV.",
              acceptance: pending ? "Preview writes zero rows." : csvAcceptance,
            },
          ],
          decisions,
          blockingQuestions: pending ? [csvQuestion] : [],
          deliveryPolicy: { decisionId: "D2", pullRequests: "none" },
          coverage: { domains: [], assessments, ...(pending ? { focus: "scope" } : {}) },
        },
        pending || text === csvComplete,
      );
    }

    if (call === "csv-open") {
      assert(text.includes("Draft saved"), text);
      return reply("The validation ownership decision needs input.");
    }

    if (automatic) {
      assert(text.includes(csvQuestion), text);

      return tool(
        "show_diagram",
        {
          title: csvDiagram,
          systemId: "import",
          view: "container",
          nodes: [
            { id: "import", kind: "system", label: "Inventory import", detail: "Warehouse CSVs" },
            { id: "preview", kind: "container", label: "Preview", detail: "Shows changes" },
            { id: "apply", kind: "container", label: "Apply", detail: "Updates inventory" },
            { id: "validate", kind: "container", label: csvOwner, detail: "Checks CSV rows" },
          ],
          edges: ["preview", "apply"].map((from) => ({
            from,
            to: "validate",
            label: "Gets row diagnostics",
          })),
        },
        "csv-diagram",
      );
    }

    if (call === "csv-diagram") {
      assert.equal(text, "Diagram shown.");
      await csvDiagramPainted.wait();

      return tool(
        "ask_user_question",
        {
          decisionId: "D1",
          question: csvQuestion,
          context: csvContext,
          recommendation: { option: csvAlternative, rationale: csvRationaleMarkdown },
          options: [
            {
              label: csvOwner,
              description: "Use **one validation rule set**.",
              tradeoffs: {
                benefits: [
                  { text: "Same row errors.", weight: 3 },
                  { text: "One fixture set.", weight: 2 },
                ],
                costs: [
                  { text: "Coupled fixes.", weight: 2 },
                  { text: "Shared release timing.", weight: 1 },
                ],
                condition: "Rules align.",
              },
            },
            {
              label: csvAlternative,
              description:
                "**Give each path its own policy.**\n\n- **Preview** reports problems without writing warehouse records.\n- **Apply** enforces the stricter rules needed for an inventory update.\n\nKeep independent fixtures for rule changes. Review both before rollout.",
              tradeoffs: {
                benefits: [
                  {
                    text: "Preview and Apply can change their rules independently as each path evolves.",
                    weight: 1,
                  },
                ],
                costs: [{ text: "Rules may drift.", weight: 3 }],
              },
            },
          ],
        },
        "csv-question",
      );
    }

    const completeBrief = request.messages.some((message) => messageText(message) === csvComplete);
    if (call === "csv-settle") {
      assert(text.includes("Properties satisfied"), text);
      if (!completeBrief) {
        await csvRecap.wait();
      }

      return candidate(
        request,
        "csv-plan",
        planTool,
        {
          ...csvPlan,
          tasks: csvPlan.tasks.map((task) => ({
            ...task,
            assignment: { capability: "standard", reasoning: "off" },
          })),
        },
        true,
      );
    }

    if (call === "csv-plan") {
      assert(text.includes("Draft saved"), text);
      return candidate(request, "csv-assess-plan", draftTool, { coverage: { assessments: [] } });
    }

    assert(
      call === "csv-assess-plan" && text.includes("Properties satisfied"),
      JSON.stringify(last),
    );

    return reply(
      completeBrief
        ? "The complete brief produced a four-task CSV plan."
        : "The CSV import draft is ready for review.",
    );
  }

  async function ownershipTurn(
    request: Completion,
    last: CompletionMessage,
    system: string,
    draft: Seed["inProgress"],
  ): Promise<Delta> {
    const call = last.tool_call_id;
    const text = messageText(last);
    if (last.role === "user" || call === "ask-owner") {
      const resolved = call === "ask-owner";
      if (resolved) {
        assert.equal(text, `Operator answer for D1: ${ownershipAnswer}`);
      } else {
        const host = system.split("# Pi host adapter")[1];
        assert(
          host !== undefined &&
            ["C4", "ownership", "Mermaid", "sequence diagram", "ask_user_question"].every((term) =>
              host.includes(term),
            ),
          host,
        );
      }

      const decision = {
        ...draft.decisions[0],
        decision: "Choose the owner of assessment freshness",
        disposition: resolved ? "resolved" : "open",
        basis: resolved ? "decided" : "observed",
        evidence: resolved ? ownershipAnswer : "The operator asked to settle ownership.",
        uncertainty: resolved ? "None" : ownershipQuestion,
      };
      const scope = {
        propertyId: "scope",
        status: resolved ? "satisfied" : "open",
        reason: resolved ? ownershipAnswer : ownershipQuestion,
      };
      const assessments = resolved
        ? [
            scope,
            {
              propertyId: "verification",
              status: "partial",
              reason:
                "R1 specifies the discovery store as the source. Exercise reopening the sidebar.",
            },
          ]
        : draft.coverage.assessments.map((item) => (item.propertyId === "scope" ? scope : item));

      return candidate(
        request,
        resolved ? "record-owner" : "draft-ownership",
        draftTool,
        {
          ...draft,
          decisions: [decision],
          blockingQuestions: resolved ? [] : [ownershipQuestion],
          requirements: [
            {
              id: "R1",
              outcome:
                "After a requirement changes, the sidebar and inspector MUST report the same assessment freshness state.",
              acceptance: resolved
                ? ownershipCriterion
                : "Reopen the sidebar after a requirement changes.",
            },
          ],
          coverage: { ...draft.coverage, focus: resolved ? "verification" : "scope", assessments },
        },
        !resolved,
      );
    }

    if (call === "draft-ownership") {
      assert(text.includes("Draft saved"), text);

      return tool(
        "show_diagram",
        {
          title: "Assessment ownership",
          systemId: "studio",
          view: "container",
          nodes: [
            {
              id: "studio",
              kind: "system",
              label: "Studio",
              detail: "Develops a specification with the operator.",
            },
            {
              id: "lead",
              kind: "container",
              label: "Lead console",
              detail: "Captures requirement edits.",
            },
            {
              id: "store",
              kind: "container",
              label: "Discovery store",
              detail: "Persists the current draft.",
            },
            {
              id: "sidebar",
              kind: "container",
              label: "Status sidebar",
              detail: "Displays the current assessments.",
            },
          ],
          edges: [
            { from: "lead", to: "store", label: "Saves revisions" },
            { from: "sidebar", to: "store", label: "Reads assessments" },
          ],
        },
        "ownership-diagram",
      );
    }

    if (call === "ownership-diagram") {
      assert.equal(text, "Diagram shown.");
      await ownershipDiagram.wait();

      return tool(
        "ask_user_question",
        {
          decisionId: "D1",
          question: ownershipQuestion,
          options: [
            { label: ownershipAnswer, description: "Persist freshness once for every view." },
            { label: "Each view", description: "Determine freshness every time a view opens." },
          ],
        },
        "ask-owner",
      );
    }

    assert(call === "record-owner" && text.includes("Draft saved"), text);
    return reply("The ownership decision is recorded.");
  }

  async function respond(request: Completion): Promise<Delta> {
    assert(seed !== undefined, "Configure provider seed before launching Pi");
    requests.push(request);
    const system = request.messages
      .filter((message) => message.role === "system")
      .map(messageText)
      .join("\n");
    const user = request.messages.findLast((message) => message.role === "user");
    const prompt = user === undefined ? "" : messageText(user);
    const last = request.messages.at(documentReadResult(request.messages) === undefined ? -1 : -3);
    assert(last !== undefined);
    const text = messageText(last);
    const call = last.tool_call_id;
    const csv = ["guided", "complete"].some((kind) =>
      system.includes(`Selected discovery · CSV ${kind}`),
    );
    if (
      csv &&
      (call?.startsWith("csv-") === true ||
        (last.role === "user" &&
          ([csvBrief, csvComplete].includes(text) ||
            ["Resume Morris discovery", "The operator froze", automaticContinue].some((start) =>
              text.startsWith(start),
            ))))
    ) {
      return csvTurn(request, last, seed.readyDraft);
    }

    if (text.startsWith(automaticContinue)) {
      return reply("Checked the saved discovery for remaining gaps.");
    }

    if (prompt.includes(ownershipPrompt)) {
      return ownershipTurn(request, last, system, seed.inProgress);
    }

    if (prompt.includes("Explain which properties remain open")) {
      if (last.role === "user") {
        await reassessment.wait();

        return candidate(request, "review-open-properties", draftTool, {
          coverage: { domains: [], assessments: [] },
        });
      }

      if (call === "review-open-properties") {
        assert(text.includes("Draft saved"), text);
      }
    }

    const graph = seed.graphDraft;
    const proposeGraph = (creating: boolean) =>
      candidate(
        request,
        "confirm-graph",
        planTool,
        {
          ...graph,
          tasks: graph.tasks.map((task) => ({
            ...task,
            assignment: { capability: "standard", reasoning: "off" },
          })),
        },
        creating,
      );
    if (prompt.includes(breakdownPrompt)) {
      if (last.role === "user") {
        return proposeGraph(true);
      }

      if (call === "confirm-graph") {
        assert(text.includes("Reassess the affected properties in Morris"), text);

        return candidate(request, "assess-draft-graph", draftTool, {
          coverage: { domains: [], assessments: [] },
        });
      }

      assert(call === "assess-draft-graph" && text.includes("Draft saved"), text);
      return reply("The draft breakdown is ready.");
    }

    if (prompt.includes(resolvePrompt)) {
      if (last.role === "user") {
        const draft = seed.readyDraft;

        return candidate(request, "close-properties", draftTool, {
          ...draft,
          coverage: {
            ...draft.coverage,
            assessments: draft.coverage.assessments.filter(({ propertyId }) =>
              ["scope", "risk", "verification", "harmony"].includes(propertyId),
            ),
          },
        });
      }

      if (call === "close-properties") {
        assert(text.includes("Properties satisfied"), text);
        return proposeGraph(false);
      }

      if (call === "confirm-graph") {
        assert(text.includes("Reassess the affected properties in Morris"), text);

        return candidate(request, "assess-final-graph", draftTool, {
          coverage: {
            domains: [],
            assessments: [
              {
                propertyId: "execution-readiness",
                status: "satisfied",
                reason: "All four reviewed beads use local integration and link to R1.",
              },
            ],
          },
        });
      }

      if (call === "assess-final-graph") {
        assert(text.includes("Properties satisfied"), text);
        return reply(reviewReady);
      }
    }

    if (prompt.includes("recorded operator answer")) {
      assert(
        system.includes("Harmony") && system.includes(guidance),
        "Native lead did not deliver the bundled Morris and data-change guidance",
      );
      await answer.wait();
      return reply("The answer is recorded. The draft is unchanged.");
    }

    if (prompt.includes(workerPrompt)) {
      return reply(workerReply);
    }

    if (prompt.includes("progress of the linked work")) {
      return reply(
        `The remaining blocker is handoff verification.\n\nThe evidence for R1 is recorded. Work on the lead sidebar is underway.\n\n${linkedSentence}\n\nThe blocked bead can run after the sidebar produces its accepted result.`,
      );
    }

    if (prompt.includes("Resume Morris discovery")) {
      return reply(
        `The proposal preserves the evidence used to assess each specification revision.\n\n${resumeSentence}\n\nHow should we verify which assessments change when the operator revises a requirement?`,
      );
    }

    return reply(
      `Verification is partial. We can save a question and resume it. We still need to exercise a change to the underlying requirement.\n\n${reviewSentence}\n\nHarmony depends on the same check. After the revision, the sidebar and inspector should flag the same property.\n\nShould the native test change R1 and check both views?`,
    );
  }

  return {
    requests,
    reads,
    errors,
    linked,
    answer,
    reassessment,
    ownershipDiagram,
    csvDiagramPainted,
    csvRecap,
    seed(records: Seed) {
      seed = records;
      Object.assign(linked, records.beads);
    },
    releaseAll() {
      for (const item of [answer, reassessment, ownershipDiagram, csvDiagramPainted, csvRecap]) {
        item.release();
      }
    },
    async fetch(http: Request): Promise<Response> {
      const url = new URL(http.url);
      if (http.method === "GET") {
        reads.push(url.pathname + url.search);
        if (http.headers.get("Bd-Project-Id") !== beadsProject) {
          return new Response(null, { status: 403 });
        }

        if (url.pathname === "/v0/beads/context") {
          return Response.json({
            project_id: beadsProject,
            backend: "dolt",
            dolt_mode: "server",
            capabilities: ["project.enforce", "issues.get", "issues.create", "issues.update"],
          });
        }

        if (url.pathname === "/v0/beads/issues") {
          return Response.json({ items: Object.values(linked), has_more: false });
        }

        if (url.pathname === "/v0/beads/dependencies") {
          return Response.json({ items: [], missing: [] });
        }

        const id = url.pathname.split("/").at(-1);
        if (
          id !== undefined &&
          url.pathname.startsWith("/v0/beads/issues/") &&
          linked[id] !== undefined
        ) {
          return Response.json(linked[id]);
        }

        return new Response(null, { status: 404 });
      }

      try {
        assert.equal(url.pathname, "/v1/chat/completions");
        const request = completionSchema.parse(await http.json());
        const delta = await respond(request);
        return complete(delta, request.model, "tool_calls" in delta ? "tool_calls" : "stop");
      } catch (error) {
        errors.push(error);
        console.error(error);
        return new Response(String(error), { status: 500 });
      }
    },
  };
}

export type SocratesProvider = ReturnType<typeof socratesProvider>;
