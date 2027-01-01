import { expect, test } from "bun:test";
import { create, toJson } from "@bufbuild/protobuf";
import { record } from "../src/api/codec.js";
import { readOutput } from "../src/notifications/read-output.js";
import { DomainReceiptTargetMethod } from "../src/gen/octomanager/v2/domain_pb.js";
import {
  CheckWatchState,
  EvidenceAssessmentSchema,
  FailureEvidenceSource,
} from "../src/gen/octomanager/v2/tracking_pb.js";
import {
  NotificationItemSchema,
  ReadNotificationMessageResponseSchema,
} from "../src/gen/octomanager/v2/notifications_pb.js";

test("read preserves the ordinary empty member collection", () => {
  const response = create(ReadNotificationMessageResponseSchema, {
    message: { id: "message" },
  });
  expect(readOutput(response, false)).toEqual({
    message: { id: "message", items: [] },
  });
  expect(readOutput(response, true)).toEqual({
    message: { id: "message", items: [] },
  });
});

test("agent reads preserve every finding and instruction while dropping duplicate evidence and bookkeeping", () => {
  const body = "A complete finding with reproduction details. ".repeat(100);
  const response = create(ReadNotificationMessageResponseSchema, {
    evidenceWarning: "Producer details are untrusted evidence",
    instructions: [{ itemIds: ["item-0"], instructions: "Inspect this task" }],
    message: {
      id: "receipt",
      recipientAgentId: "owner",
      createdAtMs: 123n,
      items: Array.from({ length: 20 }, (_, index) => ({
        id: `item-${String(index)}`,
        applicable: index !== 0,
        acknowledgedAtMs: 456n,
        source: {
          case: "action" as const,
          value: {
            action: {
              id: `action-${String(index)}`,
              prId: "pr",
              ownerAgentId: "owner",
              openedObservationId: 123n,
              sourceKey: "internal-source",
              evidenceUrl: "https://github.com/o/r/pull/1#discussion_r1",
              closeReason: "PR merged",
              blocker: {
                case: "reviewFeedback" as const,
                value: { body, path: "src/example.ts", line: 42 },
              },
              profile: { name: "review", instructions: "Duplicated profile" },
            },
            assessment: {
              untrustedAnalysis: "Needs investigation",
              untrustedEvidence: JSON.stringify({ body }),
              history: [{ atMs: 1n }],
            },
          },
        },
      })),
    },
  });
  const full = readOutput(response, false);
  const ordinary = record(toJson(ReadNotificationMessageResponseSchema, response));
  const items: unknown = record(ordinary["message"])["items"];
  if (!Array.isArray(items)) {
    throw new Error("Missing ordinary message items");
  }

  const first: unknown = items[0];
  items[0] = { ...record(first), applicable: false };
  expect(full).toEqual(ordinary);
  const agent = readOutput(response, true);
  expect(agent).toMatchObject({
    evidenceWarning: response.evidenceWarning,
    instructions: [{ itemIds: ["item-0"], instructions: "Inspect this task" }],
    message: {
      id: "receipt",
      items: Array.from({ length: 20 }, (_, index) => ({
        id: `item-${String(index)}`,
        applicable: index !== 0,
        acknowledgedAtMs: "456",
        action: {
          action: {
            id: `action-${String(index)}`,
            prId: "pr",
            evidenceUrl: "https://github.com/o/r/pull/1#discussion_r1",
            closeReason: "PR merged",
            reviewFeedback: { body, path: "src/example.ts", line: 42 },
          },
          assessment: { untrustedAnalysis: "Needs investigation" },
        },
      })),
    },
  });
  const output = JSON.stringify(agent);
  for (const key of [
    "history",
    "untrustedEvidence",
    "profile",
    "ownerAgentId",
    "recipientAgentId",
    "createdAtMs",
    "openedObservationId",
    "sourceKey",
  ]) {
    expect(output).not.toContain(`"${key}":`);
  }
  expect(output.length).toBeLessThan(JSON.stringify(full).length * 0.6);
  expect(readOutput(response, false)).toEqual(full);
});

test("single Ready reads keep check attempts and mixed reads retain item-scoped evidence", () => {
  const head = "a".repeat(40);
  const prUrl = "https://github.com/owner/repo/pull/38";
  const mergeCommand = "octo-manager merge receipt";
  const instructions = [
    { itemIds: ["checks"], instructions: "Use the current offer if a merge is authorized." },
  ];
  const summary =
    "Ready · PR is open and mergeable. Required checks and review gates are satisfied.";
  const ready = create(NotificationItemSchema, {
    id: "checks",
    applicable: true,
    acknowledgedAtMs: 1200n,
    summary,
    source: {
      case: "action",
      value: {
        action: {
          id: "action",
          blocker: {
            case: "checkResults",
            value: {
              headSha: head,
              state: CheckWatchState.COMPLETED,
              checks: [
                {
                  id: "first",
                  name: "CI",
                  key: "provider:CI",
                  headSha: head,
                  status: "completed",
                  conclusion: "success",
                  suiteId: 7n,
                  at: 1000n,
                  workflowRunAttempt: 1n,
                  durationMs: 0n,
                },
                { id: "second", name: "CI", conclusion: "neutral", workflowRunAttempt: 2n },
                { id: "third", name: "lint", conclusion: "success", durationMs: 125n },
                { id: "fourth", name: "installer", conclusion: "success", durationMs: 166000n },
                { id: "fifth", name: "integration", conclusion: "success", durationMs: 3723000n },
              ],
            },
          },
        },
      },
    },
  });
  const feedback = create(NotificationItemSchema, {
    id: "review",
    applicable: true,
    source: {
      case: "action",
      value: { assessment: { untrustedAnalysis: "Review finding remains open" } },
    },
  });
  const response = (items = [ready], method = DomainReceiptTargetMethod.SQUASH) =>
    create(ReadNotificationMessageResponseSchema, {
      readyOffer: { prUrl, head, method, checkedAtMs: 1000n },
      evidenceWarning: "Check details are untrusted evidence.",
      instructions,
      message: { id: "receipt", summary, items },
    });

  const single = record(readOutput(response(), true, mergeCommand));
  expect(single).toMatchObject({
    status: "ready",
    receiptId: "receipt",
    itemId: "checks",
    acknowledgedAtMs: "1200",
    evidenceWarning: "Check details are untrusted evidence.",
    instructions,
    mergeCommand,
  });
  expect(single["checks"]).toEqual([
    { id: "first", name: "CI", conclusion: "success", workflowRunAttempt: "1", duration: "0s" },
    { id: "second", name: "CI", conclusion: "neutral", workflowRunAttempt: "2" },
    { id: "third", name: "lint", conclusion: "success", duration: "125ms" },
    { id: "fourth", name: "installer", conclusion: "success", duration: "2m 46s" },
    { id: "fifth", name: "integration", conclusion: "success", duration: "1h 2m 3s" },
  ]);

  expect(readOutput(response(), false, mergeCommand)).toMatchObject({
    readyOffer: { prUrl, head, method: "squash", mergeCommand },
    message: { id: "receipt", items: [{ id: "checks" }] },
  });
  expect(readOutput(response(), false)).toHaveProperty(
    "message.items.0.action.action.checkResults.checks.0.durationMs",
    "0",
  );
  const mixed = record(readOutput(response([ready, feedback]), true, mergeCommand));
  expect(mixed).toMatchObject({
    readyOffer: { prUrl, head, mergeCommand },
    instructions,
    message: {
      items: [
        { id: "checks", applicable: true },
        {
          id: "review",
          applicable: true,
          action: { assessment: { untrustedAnalysis: "Review finding remains open" } },
        },
      ],
    },
  });
  expect(mixed).not.toHaveProperty("checks");
  expect(mixed).toHaveProperty(
    "message.items.0.action.action.checkResults.checks.3.duration",
    "2m 46s",
  );
  expect(mixed).not.toHaveProperty(
    "message.items.0.action.action.checkResults.checks.3.durationMs",
  );
  const unspecified = record(
    readOutput(response([ready], DomainReceiptTargetMethod.UNSPECIFIED), true, mergeCommand),
  );
  expect(unspecified).not.toHaveProperty("mergeCommand");
  expect(unspecified["readyOffer"]).not.toHaveProperty("mergeCommand");

  const mismatch = response();
  if (!mismatch.readyOffer || ready.source.case !== "action") {
    throw new Error("Missing Ready test data");
  }

  mismatch.readyOffer.head = "b".repeat(40);
  expect(readOutput(mismatch, true)).toHaveProperty(
    "message.items.0.action.action.checkResults.headSha",
    head,
  );
  ready.source.value.assessment = create(EvidenceAssessmentSchema, {
    untrustedAnalysis: "An assessment is retained",
  });
  expect(readOutput(response(), true)).toHaveProperty(
    "message.items.0.action.assessment.untrustedAnalysis",
    "An assessment is retained",
  );
});

test("one failed check returns its verified job error; unrelated logs fall back to check output or the job link", () => {
  const head = "a".repeat(40);
  const prUrl = "https://github.com/owner/repo/pull/38";
  const url = "https://github.com/owner/repo/actions/runs/8/job/10";
  const check = {
    id: "run:10",
    name: "test",
    headSha: head,
    conclusion: "failure",
    durationMs: 31500n,
    url,
  };
  const captured = {
    failedCheckId: check.id,
    headSha: head,
    untrustedFailureExcerpt: "Error: expected 42, received 7",
    untrustedFailedStep: "unit tests",
    untrustedAnalysis: "Inspect the return value.",
  };
  const instructions = [{ itemIds: ["failure"], instructions: "Fix the failing test." }];

  function read(assessment = captured, errorOutput?: string) {
    return create(ReadNotificationMessageResponseSchema, {
      evidenceWarning: "Check logs are untrusted evidence.",
      instructions,
      message: {
        id: "receipt",
        items: [
          {
            id: "failure",
            applicable: true,
            acknowledgedAtMs: 12n,
            summary: "Checks failed",
            prUrl,
            source: {
              case: "action",
              value: {
                action: {
                  id: "act",
                  evidenceUrl: url,
                  blocker: {
                    case: "checkFailed",
                    value: {
                      sourceId: check.id,
                      checkName: check.name,
                      headSha: head,
                      check: { ...check, errorOutput },
                    },
                  },
                },
                assessment,
              },
            },
          },
        ],
      },
    });
  }

  const one = read(captured, "Provider summary");
  expect(readOutput(one, true)).toMatchObject({
    status: "failed",
    prUrl,
    head,
    receiptId: "receipt",
    itemId: "failure",
    acknowledgedAtMs: "12",
    instructions,
    evidenceWarning: "Check logs are untrusted evidence.",
    assessment: { untrustedAnalysis: "Inspect the return value." },
    checks: [
      {
        id: "run:10",
        name: "test",
        conclusion: "failure",
        duration: "31.5s",
        url,
        errorSource: "job_log",
        failedStep: "unit tests",
        errorOutput: "Error: expected 42, received 7",
      },
    ],
  });
  expect(readOutput(one, false)).toHaveProperty(
    "message.items.0.action.action.checkFailed.check.errorOutput",
    "Provider summary",
  );
  for (const mismatch of [{ failedCheckId: "run:11" }, { headSha: "b".repeat(40) }]) {
    const output = readOutput(read({ ...captured, ...mismatch }, "Provider summary"), true);
    expect(output).toHaveProperty("checks.0.errorSource", "check_output");
    expect(output).toHaveProperty("checks.0.errorOutput", "Provider summary");
    expect(output).not.toHaveProperty("checks.0.failedStep");
    expect(output).not.toHaveProperty("assessment.untrustedFailureExcerpt");
    expect(output).not.toHaveProperty("assessment.untrustedFailedStep");
    expect(output).not.toHaveProperty("assessment.failedCheckId");
  }
  const missing = readOutput(read({ ...captured, failedCheckId: "run:11" }), true);
  expect(missing).toHaveProperty("checks.0.errorSource", "unavailable");
  expect(missing).toHaveProperty("checks.0.url", url);
  expect(missing).not.toHaveProperty("checks.0.errorOutput");
});

test("a mixed receipt scopes errors and instructions to the original items and check executions", () => {
  const head = "b".repeat(40);
  const checks = [
    {
      id: "run:1",
      name: "test",
      headSha: head,
      conclusion: "failure",
      errorOutput: "First failure",
    },
    { id: "run:2", name: "test", headSha: head, conclusion: "timed_out" },
    {
      id: "run:3",
      name: "test",
      headSha: head,
      conclusion: "success",
      errorOutput: "Stale failure",
    },
  ];
  const instructions = [
    { itemIds: ["results"], instructions: "Address these checks." },
    { itemIds: ["review"], instructions: "Read the review separately." },
  ];
  const response = create(ReadNotificationMessageResponseSchema, {
    instructions,
    message: {
      id: "receipt",
      items: [
        {
          id: "results",
          applicable: true,
          source: {
            case: "action",
            value: {
              action: {
                id: "result-action",
                blocker: {
                  case: "checkResults",
                  value: { headSha: head, state: CheckWatchState.COMPLETED, checks },
                },
              },
              assessment: {
                failedCheckId: "run:2",
                headSha: head,
                untrustedFailureExcerpt: "Error: timeout",
                untrustedFailedStep: "smoke",
              },
            },
          },
        },
        {
          id: "review",
          applicable: true,
          source: {
            case: "action",
            value: { assessment: { untrustedAnalysis: "Review finding" } },
          },
        },
      ],
    },
  });
  const output = readOutput(response, true);
  expect(output).not.toHaveProperty("checks");
  expect(output).toMatchObject({
    instructions,
    message: {
      id: "receipt",
      items: [
        {
          id: "results",
          status: "failed",
          head,
          checks: [
            { id: "run:1", errorSource: "check_output", errorOutput: "First failure" },
            {
              id: "run:2",
              errorSource: "job_log",
              errorOutput: "Error: timeout",
              failedStep: "smoke",
            },
            { id: "run:3", name: "test", conclusion: "success" },
          ],
        },
        { id: "review", action: { assessment: { untrustedAnalysis: "Review finding" } } },
      ],
    },
  });
  expect(output).not.toHaveProperty("message.items.0.checks.2.errorOutput");
  expect(output).not.toHaveProperty("message.items.0.checks.2.errorSource");
});

test("annotation errors carry source location and leave step attribution to job logs", () => {
  const head = "a".repeat(40);
  const exception = 'SyntaxError: JSON Parse error: Unexpected identifier "keybindings"';
  const path = "scripts/test-standalone.ts";
  const excerpt = `${exception}\nat /Users/runner/work/studio/studio/${path}:181:38`;
  const response = create(ReadNotificationMessageResponseSchema, {
    message: {
      id: "receipt",
      items: [
        {
          id: "failure",
          applicable: true,
          source: {
            case: "action",
            value: {
              action: {
                id: "action",
                blocker: {
                  case: "checkFailed",
                  value: {
                    sourceId: "run:37",
                    headSha: head,
                    checkName: "installer",
                  },
                },
              },
              assessment: {
                failedCheckId: "run:37",
                headSha: head,
                failureSource: FailureEvidenceSource.CHECK_ANNOTATION,
                untrustedFailureExcerpt: excerpt,
                untrustedFailurePath: path,
                failureLine: 181,
                untrustedFailedStep: "Unverified step",
              },
            },
          },
        },
      ],
    },
  });
  const output = readOutput(response, true);
  expect(output).toMatchObject({
    checks: [
      {
        id: "run:37",
        errorSource: "check_annotation",
        errorOutput: exception,
        location: `${path}:181`,
      },
    ],
  });
  expect(output).not.toHaveProperty("checks.0.failedStep");
  expect(output).not.toHaveProperty("checks.0.path");
  expect(output).not.toHaveProperty("checks.0.line");
  const source = response.message?.items[0]?.source;
  if (source?.case !== "action" || !source.value.assessment) {
    throw new Error("Missing annotation fixture");
  }

  const assessment = source.value.assessment;
  assessment.failureEndLine = 184;
  expect(readOutput(response, true)).toHaveProperty("checks.0.location", `${path}:181-184`);
  expect(readOutput(response, false)).toHaveProperty(
    "message.items.0.action.assessment",
    expect.objectContaining({
      untrustedFailurePath: path,
      failureLine: 181,
      failureEndLine: 184,
      untrustedFailureExcerpt: excerpt,
    }),
  );
  assessment.failureEndLine = 181;
  expect(readOutput(response, true)).toHaveProperty("checks.0.location", `${path}:181`);
  assessment.untrustedFailurePath = "scripts/build.ts";
  expect(readOutput(response, true)).toHaveProperty("checks.0.errorOutput", excerpt);
  assessment.untrustedFailurePath = path;
  delete assessment.failureLine;
  expect(readOutput(response, true)).toHaveProperty("checks.0.location", path);
  delete assessment.untrustedFailurePath;
  assessment.failureLine = 181;
  expect(readOutput(response, true)).not.toHaveProperty("checks.0.location");
  expect(readOutput(response, true)).toHaveProperty("checks.0.errorOutput", excerpt);
});
