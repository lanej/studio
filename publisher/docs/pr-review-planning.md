# PR review planning pilot

Use the review plan to decide what a reviewer needs to see in a PR. Start every description with the outcome and why it matters in prose. Add a section or a visual when it answers a specific review question.

## Generate the briefing

Run from the repository with both commits available locally.

```sh
publisher pr plan --base origin/main --head HEAD > briefing.json
```

The briefing includes the resolved target tip, proposed head, merge base, policy fingerprint, an initial set of changed paths, the exact assessment schema, and a starter assessment. Inspect the pinned diff from `revision.diffBase` to `revision.head`. Use the changed paths as an entry point into the relevant callers, contracts, and tests. Uncommitted edits are outside the review snapshot. The command returns `no_change` if the two trees have no diff.

Submit an assessment JSON file with the copied `revision` and one or more `findings`. Give each finding a stable ID within the assessment. Use the narrowest impact kind that describes the consequence.

| Status | What to supply |
| --- | --- |
| `observed` | A concrete consequence, its reach, and at least one committed source line in a changed file. Cite related unchanged callers or contracts where needed. Add a question when the reviewer needs context outside the diff. |
| `inferred` | A possible consequence, the source that led to it, and the question that would settle it. |
| `unknown` | The unresolved reviewer question. Cite any relevant source already located. |

Use `behavior`, `consumer_contract`, `durable_state`, `authority`, `rollout`, or `visual` for impact. Observed reach is `local`, `cross_boundary`, or `hard_to_reverse`. A source has the shape `{"side":"after","path":"src/store.ts","line":27}`. Before lines refer to the merge base and after lines to the proposed head.

```sh
publisher pr plan --base origin/main --head HEAD --assessment assessment.json
```

Publisher checks every cited file and line in the named revision and rejects a stale assessment. A valid citation establishes that the text exists. The plan marks claims and coverage as caller-assessed. The caller and reviewer judge whether a citation supports the claim and whether the findings cover the change. A plan includes the selected level, rules that contributed to it, evidence to supply, and unresolved questions. Plans with unknown or inferred findings are provisional. The questions remain visible for observed findings as well. The command reads local Git objects and writes JSON to stdout. It uses no model calls, coordinator state, or GitHub publication.

## Apply review policy

The default is brief for a local observed change that needs no additional context. A cross-boundary consequence, a reviewer question, or a material unknown gives at least a focused plan. An observed hard-to-reverse consequence gives a consequential plan. Descriptions can exceed the suggested depth when the evidence warrants it.

| Level | Description boundary |
| --- | --- |
| Brief | One opening paragraph. Include a linked example or visual only if it answers a reviewer question. |
| Focused | Opening prose plus a compact treatment of each distinct review question. Group evidence that answers the same question. |
| Consequential | Put the decision and highest-impact consequence in the opening. Give each distinct compatibility, rollout, recovery, or authority question the evidence needed to evaluate it. Link supporting detail when the review decision is clear from the body. |

Repository rules come from the target commit's `.publisher/pr-contract.json`. A rule can raise the minimum level and ask for evidence. Start with a path prefix for the component that owns the rule. A scoped rule applies when a changed path and a cited source match the prefix. Use repository-relative paths without a trailing slash. An older target that lacks the new contract uses Publisher defaults. A PR can propose a change to the rules for future reviews.

```json
{
  "schemaVersion": 1,
  "template": ".github/pull_request_template.md",
  "review": [
    {
      "id": "receipt-reader-recovery",
      "pathPrefix": "publisher/src/publication",
      "impact": "consumer_contract",
      "minimum": "focused",
      "evidence": ["compatibility", "recovery"]
    }
  ]
}
```

Publisher takes the highest applicable level and groups the same evidence kind with all of the findings it should support. A visual finding can call for a screenshot even on a brief PR. The caller writes the title and description. The plan remains advisory and publication keeps using the repository's existing mechanical validation.

## Acceptance criteria

| Claim | Counterexample the pilot must catch |
| --- | --- |
| Description depth follows implications. | Adding hundreds of generated lines changes the level of the same local finding, or a single-line reader change misses an applicable recovery rule. |
| The plan stays bound to its review snapshot. | A stale head, an out-of-range line, a citation on the wrong side, or an attempted head-side policy edit changes the accepted basis. |
| The agent exposes the missing knowledge. | An unknown becomes a confirmed fact or vanishes from the reviewer questions. |
| The plan reduces review work. | For a held-out real change, an independent reviewer identifies a material question the plan missed or an evidence request that does not help decide the PR. |

Record the last criterion separately from CLI pass/fail. A regression fixture can establish the command's behavior. A blind reviewer comparing the plan against a real change can challenge whether that guidance is sufficient.

## First Studio pilot

The caller assessed the launcher fixture update. An independent agent assessed the other three commits from their pinned Git objects without expected levels supplied. The planner used Publisher defaults because these targets predate the new contract.

| Studio change | Returned plan | Review question that determines the amount of evidence |
| --- | --- | --- |
| Launcher acceptance fixtures, `353f36a` | Brief | The changes rename the launcher in fixtures. A paragraph identifies what is being exercised. |
| Publisher quality-tool bump, `48bc710` | Focused | Can the frozen install and lint still run on the advertised Node versions? The transitive dependency's declared floor warranted compatibility evidence. |
| Workflow path selection, `a150f17` | Focused, provisional | Which shared inputs still select their jobs, and do hosted required checks and tag artifacts behave as intended? |
| Compact Publisher notifications, `9ff158a` | Consequential, provisional | Can existing receipts survive rollback and restart, and does native delivery retain the identity required for automatic reconciliation? |

The first run exposed a presentation defect. Questions attached to observed findings only appeared in the nested assessment. The plan now surfaces those questions alongside uncertain ones. Fixture checks exercise repository-specific rules, altered Git objects, and the difference between a one-line contract change and hundreds of generated lines.

A second assessor reviewed the dependency bump independently. The initial plan called out the changed CLI and dashboard behavior paths and asked for Node compatibility evidence. The reviewer also wanted the existing checks for repeated CLI options and dashboard link fallbacks, or an explicit gap where coverage was missing. After the briefing added a prompt about evidence for preserved behavior, a fresh assessor cited tests for both paths and kept the plan focused. That assessment asked about the hosted Node 22 check but omitted the specific engine-floor mismatch. The pilot passes the mechanical criteria. The independent comparison still found a material omission, so evidence completeness and review time remain unproven.
