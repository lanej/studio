export type Artifact = "spec.md" | "plan.md";

export interface Amendment {
  file: Artifact;
  before: string;
  after: string;
}

export const constraint = "Production credentials are out of scope.";
export const rejected = "A background scheduler would create an unattended write path.";
export const observation = "The staging trace showed a duplicate write after an ambiguous timeout.";
const originalReason = "A short recovery window limited operator exposure.";
const replacementReason = "The provider cannot distinguish a lost receipt from a lost write.";
export const question = "How long may staging receipts be retained?";
export const summaryFacts = [
  constraint,
  rejected,
  observation,
  originalReason,
  replacementReason,
  question,
];

const originalDecision = `### Retry once

Retry one timed-out request after a short delay.

**Why** ${originalReason}

**Uncertainty** Provider receipt behavior is unresolved.`;
const reversedDecision = `${originalDecision}

**Status** superseded

### Reconcile before retry

Read the receipt before considering a retry after a timeout.

**Why** ${replacementReason}

**Supersedes** [Retry once](#retry-once)

**Pull requests** None

**Uncertainty** Staging receipt retention remains open.`;

const spec = (outcome: string, acceptance: string, decisions: string) => `# Recover staging uploads

Keep the operator in control when an upload times out.

## Scope

- Staging upload recovery
- ${constraint}

## Requirements

### Recover from a timeout

${outcome}

**Acceptance**

- ${acceptance}

## Decisions

${decisions}

## Blocking questions

- ${question}
`;

const plan = (
  description: string,
  done: string,
  verify: string,
  audit: string,
) => `# Staging recovery work

Implement and verify the agreed timeout behavior in staging.

## Tasks

### Implement recovery

${description}

**Covers** [Recover from a timeout](spec.md#recover-from-a-timeout)

**Owns** \`src/recovery.ts\`

**Done when** ${done}

**Verify** ${verify}

### Exercise recovery

${audit}

**Covers** [Recover from a timeout](spec.md#recover-from-a-timeout)

**After** [Implement recovery](#implement-recovery)

**Owns** \`tests/recovery.test.ts\`

**Done when** The staging fixture records the operator-visible outcome.

**Verify** Exercise the staging fixture and inspect its receipt log.
`;

const initialOutcome = "The upload client MUST retry once after a timeout.";
const finalOutcome =
  "The upload client MUST query staging receipts before any retry after an ambiguous timeout.";
const initialAcceptance = "A timeout triggers a single retry.";
const finalAcceptance =
  "A matching receipt prevents a duplicate write. A missing receipt requires operator confirmation.";
const initialDescription = "Retry a timed-out upload once.";
const finalDescription = "Look up the original staging receipt by operation ID.";
const initialDone = "A timed-out upload makes one additional request.";
const finalDone = "No ambiguous timeout triggers an unattended retry.";
const initialVerify = "Simulate a timeout.";
const operatorVerify = "Use the staging receipt stub and record the request order.";
const finalVerify =
  "Use the staging receipt stub, record request order, and check for duplicate writes.";
const initialAudit = "Exercise a timeout in staging.";
const finalAudit =
  "Cover both a matching receipt and a missing receipt, with the operator confirmation left pending.";

export const initialArtifacts = {
  "spec.md": spec(initialOutcome, initialAcceptance, originalDecision),
  "plan.md": plan(initialDescription, initialDone, initialVerify, initialAudit),
};
export const finalArtifacts = {
  "spec.md": spec(finalOutcome, finalAcceptance, reversedDecision),
  "plan.md": plan(finalDescription, finalDone, finalVerify, finalAudit),
};

export interface RefinementTurn {
  prompt: string;
  amendments?: Amendment[];
  evidence?: string[];
  reply?: string;
  holdRevision?: true;
}

export const beforeCompaction: RefinementTurn[] = [
  {
    prompt: "Before changing anything, explain why the recovery work is limited to staging.",
    evidence: [constraint],
  },
  {
    prompt: "Could this run as a scheduled background job? Keep the alternative in our discussion.",
    reply: rejected,
  },
  {
    prompt: "Clarify that the initial retry rule applies only to timeouts in staging.",
    amendments: [
      {
        file: "spec.md",
        before: initialOutcome,
        after: "The upload client MUST retry once after a staging timeout.",
      },
    ],
  },
  {
    prompt: "Make the acceptance check count writes rather than just HTTP responses.",
    amendments: [
      {
        file: "spec.md",
        before: initialAcceptance,
        after: "A staging timeout causes exactly one additional write.",
      },
    ],
  },
  {
    prompt: "Update the implementation task to call out the staging client.",
    amendments: [
      {
        file: "plan.md",
        before: initialDescription,
        after: "Retry a timed-out staging upload once.",
      },
    ],
  },
  {
    prompt: "Use a fixture that returns a timeout after accepting the write.",
    amendments: [
      {
        file: "plan.md",
        before: initialVerify,
        after: "Simulate a timeout after the staging stub accepts the write.",
      },
    ],
  },
  { prompt: observation },
  {
    prompt: "Would a longer delay solve the trace we saw? Discuss the tradeoff before editing.",
    reply: "More time might reduce timeouts. A timeout still leaves the previous write uncertain.",
  },
  {
    prompt:
      "I've changed my mind. Supersede the retry decision. Record the receipt lookup and why it comes first.",
    amendments: [
      { file: "spec.md", before: originalDecision, after: reversedDecision },
      {
        file: "spec.md",
        before: "The upload client MUST retry once after a staging timeout.",
        after: finalOutcome,
      },
      {
        file: "spec.md",
        before: "A staging timeout causes exactly one additional write.",
        after: "A matching receipt prevents a duplicate write.",
      },
      {
        file: "plan.md",
        before: "Retry a timed-out staging upload once.",
        after: finalDescription,
      },
      { file: "plan.md", before: initialDone, after: "Receipt lookup happens before any retry." },
    ],
  },
  {
    prompt: "Make the test task cover the matching receipt, using its operation ID.",
    amendments: [
      {
        file: "plan.md",
        before: initialAudit,
        after: "Exercise a matching staging receipt using its operation ID.",
      },
    ],
  },
  {
    prompt: "What about a missing receipt? Keep receipt retention open until ops answers.",
    evidence: [question],
  },
  {
    prompt: "Require explicit operator confirmation if no receipt is found.",
    amendments: [
      {
        file: "spec.md",
        before: "A matching receipt prevents a duplicate write.",
        after: finalAcceptance,
      },
      { file: "plan.md", before: "Receipt lookup happens before any retry.", after: finalDone },
    ],
  },
  { prompt: "Check which earlier option we rejected and why.", evidence: [rejected] },
  {
    prompt: "Hold the current revision so I can edit the verification text in my editor.",
    holdRevision: true,
  },
];

export const operatorEdit: Amendment = {
  file: "plan.md",
  before: "Simulate a timeout after the staging stub accepts the write.",
  after: operatorVerify,
};

export const afterCompaction: RefinementTurn[] = [
  {
    prompt:
      "Continue the same draft. Recall our staging constraint and the observation that changed the decision.",
    evidence: [constraint, observation, rejected],
  },
  {
    prompt: "Reconcile the resumed task with the missing-receipt acceptance criterion.",
    amendments: [
      {
        file: "plan.md",
        before: "Exercise a matching staging receipt using its operation ID.",
        after: finalAudit,
      },
    ],
  },
  {
    prompt: "Keep my receipt stub wording and add a duplicate-write check.",
    amendments: [{ file: "plan.md", before: operatorVerify, after: finalVerify }],
  },
  {
    prompt: "Explain why the first decision was reasonable at the time.",
    evidence: [originalReason],
  },
  { prompt: "Confirm which decision is active and why.", evidence: [replacementReason] },
  { prompt: "Confirm the unanswered retention question is still open.", evidence: [question] },
  { prompt: "Prepare the task breakdown for inspection. Keep the plan pending my decision." },
];
