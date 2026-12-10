# Response-driven retries in Ky

A selective explanation of [sindresorhus/ky#779](https://github.com/sindresorhus/ky/pull/779): how a response hook can force another attempt while preserving retry limits, request state, and hook control.

The public PR was captured before the OneSheet rename with `pr-flow analyze`. The calling agent authored these stories from the saved evidence and source excerpts. Every diagram relationship is marked conceptual: private methods and hook callbacks exceed the static resolver's guarantees.

Read the [worked agent/tool transcript](walkthrough.md) to follow the framing, queries, source checks, and authoring decisions behind this explanation.

- Captured head: `f5ad950742ffe468fa12f959c64246a30afaeb85`
- Captured merge base: `836feb45599e937f50f0d1e51ce4b791188a8c3c`
- [Saved analysis](analysis/analysis.json), excluding test paths.
- [Detailed story](story.json), [grouped story](grouped-story.json), and [narrow overview](overview-story.json).

## Detailed explanation

![Response-driven retries, including limit exhaustion, request replacement, hook control, and the retry loop.](detail-782/diagram.svg)

Inspect the [source links](detail-782/diagram.md) and [layout](detail-782/layout.json). A [526px version](detail-526/diagram.svg) preserves the same story at a narrower width.

## Semantic roles

![Ky retry explanation with neutral icons marking external requests, decisions, delays, and logic.](role-preview-782.png)

The agent adds optional roles to a [separate authored story](role-story.json): an external-service marker for fetching and inspecting the response, diamonds for the retry limit and hook choices, a clock for the delay, and code-square markers for state changes and signaling. These are explanatory annotations supported by the source; the static analyzer does not assign them. Ky has no database in this explanation, so it receives no storage marker. Rectangular cards, meaningful branch labels, and change-status colors retain their existing jobs. The authored edge roles make the narrative arrows solid and the retry a return connection; static evidence kinds remain conceptual. Inline references such as `ForceRetryError` and `beforeRetry` use monospace text with measured backgrounds.

Inspect the [SVG](roles-782/diagram.svg), [source links](roles-782/diagram.md), and [role and icon geometry](roles-782/layout.json). The original stories above use generic step icons.

```sh
one-sheet render examples/ky-retry/analysis --request examples/ky-retry/role-story.json --output /tmp/ky-roles
```

## Source excerpts

![Ky retry flow anchored by the forced-retry throw and retry-limit guard from the captured PR.](excerpt-preview-782.png)

This [authored story](excerpt-story.json) keeps the same seven responsibilities and adds two short code anchors: the `ForceRetryError` throw at `Ky.ts:72` and the retry-limit guard at `Ky.ts:306–308`, both from the captured head. The text was copied from the saved [response-handling query](walkthrough/source-response-handling.json) and [retry-policy query](walkthrough/source-after-policy.json). The renderer validates those references and ranges; it does not independently verify the copied text. The Octocat links `Ky.ts:72` and `Ky.ts:306–308` identify the cited file and line range and match the pinned links below the image in the generated Markdown. The original tab-indented text remains in the story, while code panels show common indentation removed and marked visual continuations.

Inspect the [SVG](excerpts-782/diagram.svg), [pinned source links](excerpts-782/diagram.md), and [line mappings and bounds](excerpts-782/layout.json). Other cards retain prose and inline references, keeping code selective.

```sh
one-sheet render examples/ky-retry/analysis --request examples/ky-retry/excerpt-story.json --output /tmp/ky-excerpts
```

## Shared retry machinery

![The same explanation with a group around the shared retry machinery.](grouped-782/diagram.svg)

Inspect the grouped layouts at [782px](grouped-782/layout.json) or [526px](grouped-526/layout.json).

## Narrow overview

![Forced retries keep safeguards: request a retry, enforce the limit, prepare the request, and preserve hook control.](overview-294/diagram.svg)

This separately authored overview fits the 294px column. The renderer preserves the detailed story and returns a fit error when it cannot fit; it never automatically drops detail to create this overview.

## Reproduce

Run from the repository root, using fresh output directories:

```sh
one-sheet render examples/ky-retry/analysis --request examples/ky-retry/story.json --output /tmp/ky-detail --width 782
one-sheet render examples/ky-retry/analysis --request examples/ky-retry/grouped-story.json --output /tmp/ky-grouped --width 526
one-sheet render examples/ky-retry/analysis --request examples/ky-retry/overview-story.json --output /tmp/ky-overview --width 294
```

Rendering needs only the saved analysis and story. Ky's application and tests were not executed. Source links point to the captured commits; they support the explanation without establishing runtime behavior.

Ky source-derived evidence is retained under its [MIT license](KY-LICENSE.txt).
