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

The shipped configuration sets five levels. Publisher picks the highest level matched by the assessed findings. The visible-word ranges give each level a minimum and leave room for evidence when the consequences warrant it.

| Level | When it applies | Visible words | What reviewers see first |
| --- | --- | ---: | --- |
| Brief | A local change with enough context to review. | 8–120 | Outcome in one paragraph. |
| Focused | A reviewer question, an uncertain finding, or another cross-boundary change. | 30–280 | Outcome, early visual, and direct answers. |
| Substantial | A cross-boundary contract, durable state, authority, or rollout change. | 60–450 | Outcome, a visual comparing affected cases, and evidence for each material question. |
| Consequential | A hard-to-reverse change. | 90–650 | Outcome, early visual, then the decision and its compatibility or recovery context. |
| Critical | A hard-to-reverse change in authority. | 120–900 | Outcome, early visual, decision, and the response to failure. |

Commit review policy at [.publisher/review-intake.json](../../.publisher/review-intake.json). Publisher ships a [default configuration](../src/publication/default-review-intake.json) with Brief, Focused, Substantial, Consequential, and Critical. The [version 3 JSON Schema](../schemas/review-intake.v3.schema.json) covers the ordered list of levels and scoped rules. Publisher reads the PR target commit, so policy changes take effect once they reach that branch.

Give each level a stable `id`, a display `name`, its `boundaries`, and a description `schema`. List levels from least to most demanding. Boundary fields match the assessment’s `status`, `reach`, `impact`, and `hasQuestion`. Match every field supplied in `when`; arrays list alternatives for one field. For each finding, Publisher chooses the highest matching level and reports the boundary ID. Put one unconditional `when: {}` in the first level. Scoped `rules` can raise the minimum to any configured level ID. The `observedEvidence` map sets the evidence each observed impact calls for. The shipped configuration asks for screenshots on visual changes and compatibility and recovery evidence on durable-state changes.

The level’s `schema` sets the word limits, early visual, marked decision, supporting Markdown, and scanning rules. It can also require named `sections` in `prose`, `table`, or `prose-or-table` form. For example, a Migration level can match local durable-state changes and require a table of rollback triggers. The planner generates a hidden marker for each section and includes its required field and allowed block kind in the returned description JSON Schema.

```json
{
  "id": "migration",
  "name": "Migration",
  "boundaries": [
    { "id": "durable_local", "when": { "impact": ["durable_state"], "reach": ["local"] } }
  ],
  "schema": {
    "limits": { "opening": { "min": 6, "max": 45 }, "paragraphMax": 60, "listItemMax": 32, "visible": 240 },
    "visual": "optional",
    "decision": true,
    "supporting": "gfm",
    "scanning": { "pattern": "f-pattern", "blocks": ["opening"], "leadWords": { "min": 2, "max": 8 } },
    "sections": [{ "id": "rollback", "name": "Rollback triggers", "format": "table" }]
  }
}
```

Add this level to the ordered list after the lighter levels it should supersede. Set `scanning` to `null` to allow regular opening prose.

Publisher checks rendered Markdown in the selected blocks. Each starts with a bold phrase in the configured range and continues the same sentence in regular text. `marked_prose` covers marked decisions, answers, and prose evidence, including one-paragraph GitHub callouts. An evidence table uses its first column for the conditions readers compare. A required visual appears immediately after the opening. The review author supplies the outcome, decision, and answers. The reviewer judges which facts matter.

A scoped rule can raise the minimum level or request evidence. For a rule with a `pathPrefix`, a changed path and a cited source must both match that repository-relative prefix. Publisher takes the highest applicable level and groups evidence of the same kind. A finding can still require a screenshot or diagram independently of the level’s visual default.

A version 1 opt-in keeps the default levels and any rules in `.publisher/pr-contract.json`. A version 2 policy keeps its three levels and their configured limits. A target without an intake file can use local planning with the shipped defaults. Draft creation uses the publication contract. The review briefing exposes `reviewLevels`, and the assessed plan includes the selected ID, name, and description contract. Regenerate assessments created before version 3.

## Check the description before requesting review

The plan's `descriptionTemplate` is a Markdown scaffold with hidden markers for the evidence and answers the assessment requires. Keep those markers and replace the prompts with your prose, then check it locally with the same validator used at intake.

```sh
publisher pr plan --base origin/main --head HEAD --assessment assessment.json --body-file description.md
```

The shipped levels keep the opening at 6–45 words. The paragraph ceiling ranges from 60 to 80 words, and the bullet or marked-answer ceiling ranges from 32 to 48. Read the selected template for the exact limits. In a version 3 policy, `schema.limits.visibleMin` sets the total visible-word minimum and `visible` sets the maximum. Supply the outcome, decision, answers, and evidence reviewers need to meet the range. Visible words include prose, bullets, table cells, link labels, and the summary labels of collapsed sections. Mermaid diagrams, image alt text, fenced code, and the contents of collapsed sections sit outside the word budget.

Write for F-pattern scanning. Put the outcome first, then the visual. Start each supporting paragraph or bullet with the subject, decision, or action reviewers need. Studio’s four levels above Brief require a bold phrase of 2–8 words at the start of the opening and every marked paragraph or callout. Continue the same sentence in regular text, as in “**Queued reviews keep their Git pins** when the description changes.” In tables, put the cases reviewers compare in the first column. Brief descriptions can use plain prose. [F-pattern reading research](https://www.nngroup.com/articles/f-shaped-pattern-reading-web-content/).

Preflight reports `descriptionLimits.scanLead`, `descriptionCheck.visibleWords`, and line-specific `descriptionCheck.writingFindings`. Publisher flags weak lead-ins, standalone labels in required leads, whole-paragraph bold, and generic or bare link labels. Read the opening and the first few words of each later block on their own. They should tell the reviewer what changed, what they need to decide, and where to look for evidence.

Put the scan-first visual directly after the opening, before supporting prose. Use a labeled screenshot for appearance, a Mermaid graph or diagram for a flow or trend, or a comparison table with at least two columns and a data row. When the assessment specifically requires a screenshot or diagram, prefix an HTTPS image's alt text with `Screenshot:` or `Diagram:`. A Mermaid block also satisfies a diagram requirement.

Answer each assessed question directly in prose. Put the generated `<!-- review:answer ID -->` marker immediately before a paragraph or a one-paragraph GitHub callout. Use the same approach for decisions. An evidence marker can also label a populated table. Stack markers when the same block addresses several requirements. GitHub hides the markers. Publisher rejects missing, duplicate, or unknown markers and placeholder answers. Preflight extracts the visible content into `descriptionCheck.structuredDescription` and checks it against the assessment's JSON Schema.

After the opening and scan-first visual, use a callout to surface a caveat or action, a table to compare outcomes, a task list for actions someone needs to track, or a fenced example to show an invocation or behavior. Keep machine dumps and code blocks over 12 lines folded. [GitHub callout syntax](https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#alerts).

A [brief fixture rename](review-examples/launcher-fixture.md) fits one paragraph. A [focused notification preview](review-examples/notification-preview.md) adds a screenshot. A [substantial retry contract](review-examples/review-retry.md) compares what callers see after interruption.

A [consequential rollout](review-examples/assessed-review-intake.md) adds a compatibility decision and recovery warning. A [critical merge authority change](review-examples/merge-authority.md) shows who can act, when approval expires, and how to recover an uncertain write.

Use the description to explain the intended outcome, the context reviewers need, and the material consequences. Leave routine verification results in the checks. Link code or tests inline on the claim they help the reviewer evaluate. Name any verification limits that affect the decision. [Code review standards and guidelines](https://lanej.io/writing/code-review/).

Put machine-readable evidence, raw output, and long code at the end in collapsed `<details>` with a short, descriptive `<summary>`. Agents can read this material in the raw PR Markdown, and human reviewers can expand it when they need it. Keep compatibility risks, recovery conditions, review decisions, and relevant gaps visible. Publisher checks layout and evidence form. The reviewer still decides whether each item supports the claim and whether the assessment missed a material consequence.

Save the description on the draft PR, then supply `--assessment assessment.json` to `publisher review request`. Use a checkout with the draft's exact target and head commits. Publisher checks the saved GitHub body and uses the same pinned policy as preflight, then rechecks that the draft still has the same head, target, and body before requesting review. An already accepted request ID remains recoverable. For opted-in drafts, Producer verifies the queued target, head, and comparison base before reading code. Description-only edits leave the queued review valid. If a pinned Git revision changes while queued, submit a new assessed request. Use updated Publisher and Producer clients for opted-in reviews.

Before rolling Producer back against the same review database, let assessed requests finish. Older workers can consume retained requests without recognizing their snapshot pins.

## Acceptance criteria

| Claim | Counterexample the pilot must catch |
| --- | --- |
| Description depth follows implications. | Adding hundreds of generated lines changes the level of the same local finding, or a single-line reader change misses an applicable recovery rule. |
| The plan stays bound to its review snapshot. | A stale head, an out-of-range line, a citation on the wrong side, or an attempted head-side policy edit changes the accepted basis. |
| The agent exposes the missing knowledge. | An unknown becomes a confirmed fact or vanishes from the reviewer questions. |
| The opening and marked prose are easy to scan. | A required lead is buried mid-paragraph, reads as a standalone label, or exceeds eight words. |
| The plan reduces review work. | For a held-out real change, an independent reviewer identifies a material question the plan missed or an evidence request that does not help decide the PR. |

Record the last criterion separately from CLI pass/fail. A regression fixture can establish the command's behavior. A blind reviewer comparing the plan against a real change can challenge whether that guidance is sufficient.

## First Studio pilot

The caller assessed the launcher fixture update. An independent agent assessed the other three commits from their pinned Git objects without expected levels supplied. This pilot used the initial three Publisher levels because those targets predate the current contract.

| Studio change | Returned plan | Review question that determines the amount of evidence |
| --- | --- | --- |
| Launcher acceptance fixtures, `353f36a` | Brief | The changes rename the launcher in fixtures. A paragraph identifies what is being exercised. |
| Publisher quality-tool bump, `48bc710` | Focused | Can the frozen install and lint still run on the advertised Node versions? The transitive dependency's declared floor warranted compatibility evidence. |
| Workflow path selection, `a150f17` | Focused, provisional | Which shared inputs still select their jobs, and do hosted required checks and tag artifacts behave as intended? |
| Compact Publisher notifications, `9ff158a` | Consequential, provisional | Can existing receipts survive rollback and restart, and does native delivery retain the identity required for automatic reconciliation? |

The first run exposed a presentation defect. Questions attached to observed findings only appeared in the nested assessment. The plan now surfaces those questions alongside uncertain ones. Fixture checks exercise repository-specific rules, altered Git objects, and the difference between a one-line contract change and hundreds of generated lines.

A second assessor reviewed the dependency bump independently. The initial plan called out the changed CLI and dashboard behavior paths and asked for Node compatibility evidence. The reviewer also wanted the existing checks for repeated CLI options and dashboard link fallbacks, or an explicit gap where coverage was missing. After the briefing added a prompt about evidence for preserved behavior, a fresh assessor cited tests for both paths and kept the plan focused. That assessment asked about the hosted Node 22 check but omitted the specific engine-floor mismatch. The pilot passes the mechanical criteria. The independent comparison still found a material omission, so evidence completeness and review time remain unproven.

## Path-triggered evidence contracts

See the [contract cookbook](review-contract-cookbook.md) for complete examples and repository-aware initialization.

Version 3 policies may also declare `evidenceContracts`. These rules operate on the complete committed path diff, including deleted paths and both paths of a rename, not on the assessment's selected findings or the path preview. They do not raise the description level. Multiple matched contracts are cumulative. Policies are read from the target commit; a proposed change cannot remove an active requirement.

Define a contract in terms of named evidence tables and a requirement that refers to their IDs. A table's ordered fields describe the visible Markdown columns and the values each row must contain. For example:

```json
{
  "evidenceContracts": [
    {
      "id": "settings-ui",
      "paths": ["web/src/**", "!web/src/tests/**"],
      "tables": [
        {
          "id": "comparison",
          "fields": [
            { "name": "State", "type": "text" },
            { "name": "Before", "type": "image", "imageKind": "screenshot", "revision": "base" },
            { "name": "After", "type": "image", "imageKind": "screenshot", "revision": "head" }
          ],
          "distinct": [["Before", "After"]]
        }
      ],
      "require": "comparison"
    }
  ]
}
```

Patterns use a deliberately limited GitHub Actions-style subset: literal path segments, `*` within a segment (zero or more characters), `**` as a whole segment (zero or more segments), and leading `!` to exclude. Match case-sensitively from the repository root, including dotfiles. Evaluate in order per path; a later positive match can re-include a path. Each rule needs at least one inclusion. Unsupported metacharacters, absolute paths, empty segments, and traversal segments are rejected; shell expansion and GitHub's other pattern operators are not implemented. Choose narrow paths that justify the evidence cost.

### Define evidence and composition

| Field type | Required cell | Optional constraints |
| --- | --- | --- |
| `text` | Substantive visible text, not a placeholder | `enum` (allowed labels), `requiredValues` (mandatory labels across valid rows) |
| `code` | One substantive inline code span, e.g. a command or short output | |
| `link` | One descriptive HTTPS Markdown link, e.g. a recording or long output | |
| `image` | One HTTPS Markdown image with descriptive alt text | `imageKind`: `image`, `screenshot`, or `diagram`; the latter two require the matching colon-prefixed alt text |
| `number` | Finite numeric value | Inclusive `min` and/or `max` |
| `boolean` | Literal `true` or `false` | `equals` for a required value |

Any field may declare `revision: "base"` (the merge base, not the target tip) or `"head"`. The table's hidden marker binds both revisions; the field annotation tells the reviewer which revision the value claims to represent. The validator does not establish the provenance of the value. Field names are unique, plain Markdown-safe column names. Every field is required in every row. `minRows` defaults to one. Optional `distinct` groups name two or more fields of the same type whose parsed values must differ within each row; links and images compare normalized HTTPS URLs without fragments.

### Require value and matrix coverage

A row count does not establish coverage. A text field's optional `enum` restricts every row to an allowed value, and `requiredValues` requires each listed value to appear in at least one valid row. The lists are independent: if an enum exists, required values must belong to it; otherwise extra substantive labels are allowed. For example, `{"name":"Viewport","type":"text","enum":["desktop","mobile","tablet"],"requiredValues":["desktop","mobile"]}` requires desktop and mobile evidence and permits tablet.

To require a verification matrix, add `coverage` to a table. Its keys refer to text columns, and each list defines the values that must be combined with all the other axes. For example, a complete screenshot table for two viewports and two themes:

```json
{
  "id": "comparison",
  "fields": [
    { "name": "Viewport", "type": "text", "enum": ["desktop", "mobile", "tablet"] },
    { "name": "Theme", "type": "text", "enum": ["light", "dark"] },
    { "name": "Before", "type": "image", "imageKind": "screenshot", "revision": "base" },
    { "name": "After", "type": "image", "imageKind": "screenshot", "revision": "head" }
  ],
  "distinct": [["Before", "After"]],
  "coverage": {
    "Viewport": ["desktop", "mobile"],
    "Theme": ["light", "dark"]
  }
}
```

Publisher requires four valid rows: desktop/light, desktop/dark, mobile/light and mobile/dark. The combinations must co-occur within individual rows, not merely appear somewhere in the columns. Multiple rows with the same combination do not cover a missing combination. Extra valid rows (for example tablet/light) are permitted; coverage does not itself restrict allowed values. Independent `requiredValues`, `minRows`, and `distinct` constraints remain cumulative. Invalid rows never contribute to value or matrix coverage. A table must satisfy all its constraints before it can satisfy an enclosing `allOf` or `anyOf` requirement.

Labels compare exactly, case-sensitively, after extracting and trimming visible Markdown text. Use substantive, trimmed, single-line labels (at most 80 characters each) without control characters or angle brackets. Ordinary emphasis and inline code are accepted; hidden or struck-through text, images and other non-label markup do not count. Nonempty, unique lists are limited to 32 labels each; a matrix may contain at most 100 combinations. Coverage axes must name declared text columns, and their values must belong to the field's enum when one is specified. A matrix that forces equal values in a declared distinct group is rejected. The scaffold describes the required axes and the number of combinations; diagnostics name missing labels and combinations, showing the first eight with a remaining count when necessary. Existing policies without these options remain unchanged. Configure evidence and visible-word budgets to fit the matrix, and upgrade Publisher before adopting the new fields in a target policy.

### Compose tables

A requirement is a table ID, `{"allOf": [...]}` (every member), or `{"anyOf": [...]}` (at least one member). Members may be nested requirements. For example, `{"allOf":["assertions",{"anyOf":["recording",{"allOf":["command","output"]}]}]}` requires assertions plus either a recording or both command and output. Every referenced table must exist, and every declared table must be referenced. No empty groups, executable expressions, negation, or arbitrary provider calls are supported. The schema bounds a contract to 12 tables, 12 columns per table, eight members per group and three levels of groups; the policy remains within the existing 16 KiB limit.

### Author the evidence

The briefing and resolved plan list triggered contracts, normalized table definitions, their requirement expressions, and matching paths (up to 80 per contract, with an omitted count). The description template generates a marked table for each declaration. Complete the tables needed to satisfy the expression and remove unused alternative scaffolds. Any supplied marked table must be valid even if another branch already satisfies the expression. Table text still counts against the selected level’s visible-word budget; keep required schemas and row counts proportionate, and configure the level limits to accommodate them. Place the visible tables immediately after the opening (and other scan-first visuals), before supporting prose or folded material. Use each table marker once; it contains the contract ID, merge-base SHA, head SHA and table ID. Regenerate the plan and capture fresh evidence if either revision changes.

Use an HTTPS Markdown image such as `![Screenshot: Settings dialog before](https://example.com/before.png)`, or a descriptive HTTPS Markdown link for a recording. Use synthetic/redacted data when capturing private applications; keep evidence accessible to authorized reviewers. A labeled screenshot or diagram embedded in a valid evidence table can also satisfy an assessed screenshot or diagram requirement. Other assessment-driven requirements still apply. Preflight returns the satisfied table IDs and actionable errors naming the missing requirement or invalid field.

### Migrate a legacy contract

Old `kind` policies remain supported; Publisher translates them to the same declarative evaluation model without changing their glob triggers or policy fingerprint. Studio's policy uses the declarative form. Older Publisher versions do not recognize the new shape; upgrade before committing a migrated target policy.

| Legacy kind | Equivalent declarations |
| --- | --- |
| `ui` | One candidate table with State and After screenshot |
| `ui-comparison` | One comparison table with State and distinct Before/After screenshots |
| `tui` | `anyOf` sequence table (Scenario, distinct Start/End screenshots) or recording table (Scenario, Recording link) |
| `performance` | One benchmark table with Workload, Metric, Unit, finite numeric Before/After, Environment and Reproduce text |

Legacy policies keep their existing markers and descriptions: the unqualified marker is accepted if its table header identifies exactly one declaration. Use explicit table IDs in newly generated markers, especially for multiple tables with identical headers. The legacy reproduction field stays text to avoid rejecting existing descriptions; new policies can opt into the stricter inline-code field. Existing assessments remain valid against unchanged policy and Git pins; after a target policy migration regenerate the briefing and assessment.

Preflight and review intake reject missing, duplicate, folded, stale, or malformed evidence tables. Draft publication remains unchanged. Publisher validates declared revisions and visible data shape, not artifact accessibility, provenance, semantic accuracy, workload equivalence, benchmark results or the truth of a Boolean assertion. It does not execute commands, fetch artifacts, or judge whether the evidence is sufficient. The author must inspect the rendered evidence and the reviewer must judge the claims. There is no silent waiver; adjust overbroad policy in a separate target-branch change.

## Evidence producers

`publisher pr evidence` is a local, optional bridge from tools that collect evidence to the existing declarative review-intake policy. The producer supplies rows; Publisher recomputes the triggered contracts from the same pinned target and head, validates each supplied table with the normal evidence evaluator, and emits Markdown with qualified revision markers. A producer cannot change the policy or waive a contract. Manual tables remain supported.

### Generic manifest

Copy the entire `revision` from `publisher pr plan --base origin/main --head HEAD`. The [version 1 evidence manifest JSON Schema](../schemas/evidence-manifest.v1.schema.json) defines the producer interchange. Each table names its triggered contract and table ID; each row maps exact declared field names to typed values. Text and code are plain strings, numbers and booleans are native JSON values, and image/link fields are objects with a descriptive `label`, a reviewer-accessible HTTPS `url`, and optional SHA-256 of the referenced artifact. Publisher adds the declared screenshot/diagram prefix and escapes Markdown rather than accepting raw table markup. Sources can record local input digests and reported pass/fail status; none are attestations.

For example, emit a performance evidence manifest from an existing briefing, substituting actual measurements:

```sh
jq -n --slurpfile brief briefing.json '{
  schemaVersion: 1,
  revision: $brief[0].revision,
  producer: "benchmark-runner",
  tables: [{
    contractId: "performance", tableId: "benchmark",
    rows: [{Workload:"100 requests", Metric:"p95", Unit:"ms",
            Before:20, After:15, Environment:"Linux x64",
            Reproduce:"bun run bench"}]
  }]
}' > evidence.json
publisher pr evidence --base origin/main --head HEAD --manifest evidence.json
```

The JSON result contains the validated `manifest`, `markdown`, `satisfiedContracts`, `remainingContracts` and `complete`. A successful exit means all **supplied tables** are valid; `complete: false` explicitly identifies obligations still to supply (for example a different producer or a manually authored table). Missing required values or combinations in a supplied table, unknown targets, duplicate tables, malformed values, or a stale target/head/merge-base/policy digest exit nonzero. Combine the emitted snippets and manual evidence after the opening paragraph, then run the normal assessed `pr plan --body-file` preflight; the saved PR description still needs to satisfy all contracts and review-level constraints at intake.

### Viewrule: saved before/after web UI evidence

[Viewrule](https://github.com/lanej/viewrule) is the first optional producer. It is not installed, invoked, or required by Publisher. Use the repository's existing calibrated application setup. Check and verify the merge-base and head applications in separate clean checkouts, using the same URL, fixture data, engine/browser, and Viewrule contract. Run `viewrule check --full --url "$APP_URL"` and `viewrule verify` for each; preserve the baseline report and captures outside disposable run retention. Use the resulting saved files with Viewrule 0.10.0+:

```sh
viewrule compare --before before-run/report.json --after after-run/report.json --output comparison
```

Supply the produced `comparison/comparison.json`, a page name (and optional exact `checkpoint`), a triggered table with State, optional Viewport, Before and After screenshot fields, and explicit HTTPS references to its original overview captures. The table's Viewport coverage sets the default selection; use `viewports` in the input to select additional states or a legacy table's desired viewports. The adapter uses Viewrule's page/checkpoint/viewport names and dimensions, not inferred desktop/mobile sizes. Initial repository setup uses the nearest staged Viewrule configuration to seed viewport coverage; adapt an existing authored Publisher policy explicitly if viewport names differ. If coverage spans multiple pages, use a generic manifest or manual evidence rows to combine actual captures rather than claiming one page covers the entire matrix. For example, given a complete saved comparison:

```sh
jq -n --slurpfile brief briefing.json '{
  revision: $brief[0].revision,
  comparison: "comparison/comparison.json",
  contractId: "web-ui", tableId: "comparison", page: "Orders",
  references: {
    "before/capture-1.png": "https://example.com/base-desktop.png",
    "after/capture-1.png": "https://example.com/head-desktop.png",
    "before/capture-2.png": "https://example.com/base-mobile.png",
    "after/capture-2.png": "https://example.com/head-mobile.png"
  }
}' > viewrule-input.json
publisher pr evidence --base origin/main --head HEAD --producer viewrule --producer-input viewrule-input.json
```

Use actual capture paths from the comparison, not assumed capture numbering or example URLs. The request explicitly associates the saved reports with the briefing's Git revision; Viewrule's report does not attest to a Git commit. The adapter accepts comparable states only, checks the original report and selected overview SHA-256 digests and PNG header dimensions, requires chronological reports and a reported passing head review, and rejects missing, incomplete, stale-reused or non-comparable states. A before review may report design failures if its capture is complete. An unchanged viewport can have identical image bytes but requires separate before/after image references. If the comparison intentionally changes Viewrule's rules/config, browser, URL, or capture dimensions, use manually documented evidence or a generic manifest instead of presenting the pair as comparable. Extra state dimensions, such as theme, need a manifest/manual rows that actually establish those values.

The command only reads explicit bounded regular files (no symlinked artifacts); manifests are capped at 128 KiB, saved comparison/reports and individual selected captures at 32 MiB each, overview inputs at 256 MiB total, and tables at 100 rows. It does not download or upload referenced evidence, re-run Viewrule checks, inspect screenshot contents, verify that remote URLs contain the local bytes, prove Git provenance, or establish an independent review. All producer results identify provenance as `caller_asserted`. Reviewers and application CI remain responsible for those claims. Inspect screenshots for sensitive information before sharing.

## Personal contributor evidence

Repository review policy remains authoritative at the pinned target revision. Contributors can independently seed a private policy, including repository-aware Viewrule matrices, without owning or enrolling the repository:

```sh
publisher pr evidence-init --scope personal --json
publisher pr plan --personal --base TARGET_SHA --head HEAD_SHA --json
publisher pr evidence --personal --require-complete --base TARGET_SHA --head HEAD_SHA --manifest EVIDENCE.json --json
```

The initializer creates or preserves `publisher-personal-evidence.json` in the current worktree's absolute Git directory (mode 0600 on creation). Edit the returned path to calibrate contracts. It uses the same bounded index detector as repository initialization; it never stages changes, starts Publisher services, fetches data or uploads artifacts. `--scope repository` instead seeds only `.publisher/review-intake.json`, without creating a publication contract or PR template. Repository intake becomes authoritative only when committed to the target branch.

The personal plan reports the personal policy path/digest and the target revision, policy source and triggered target requirements separately. Use its personal revision in manifests. Changing either policy, diff base, or head invalidates old personal manifests. A personal policy cannot alter the target's review levels, evidence requirements, body validation, or publication path. With `--require-complete`, missing or incomplete applicable contracts produce a nonzero exit status; omit the source only when no contract applies. This is a local preflight, not an imposed GitHub check.

Personal manifests may reference existing bounded regular artifacts with absolute `file://` URLs; optional SHA-256 values are verified, and local references never produce publishable Markdown. With `--producer viewrule --producer-input FILE`, pass the personal revision and saved comparison; omit the references mapping to use the digest-verified local screenshot files automatically. The ordinary target-policy commands continue to require explicit reviewer-accessible HTTPS references. Do not copy personal artifact paths or evidence into an upstream PR without separately satisfying its requirements.
