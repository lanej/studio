# An agent explains Ky's forced retries

This worked transcript follows [sindresorhus/ky#779](https://github.com/sindresorhus/ky/pull/779). The CLI calls were executed against the real PR and its saved analysis. The agent messages are an authored illustration of the interaction, not a verbatim model-session log. Tool responses below are excerpts; the linked JSON files contain the complete responses.

Commands run from the repository root. `pr-flow` denotes the built CLI; the replay used `target/debug/pr-flow`. Output directories must be fresh. Source queries require the Git cache populated by `analyze`; the captured response files remain readable without it.

**User → agent**

> Explain how this PR lets response hooks force a retry without bypassing retry limits or losing request state and hook control. Give reviewers a compact overview and supporting detail.

The framing goes to the agent. Pr-flow receives structured requests for evidence and rendering.

## 1. Capture the PR

**Agent → pr-flow**

```sh
pr-flow analyze https://github.com/sindresorhus/ky/pull/779 --output artifacts/walkthrough/live-analysis
```

**pr-flow → agent** ([complete response](walkthrough/capture-response.json))

```json
{
  "analysis_id": "3bb782bea0c46f9a72d53bce6b1ab9232a0e2199ec0b258818f40aa2091e4d08",
  "changes": {"added": 10, "changed": 16, "removed": 0, "retained": 99},
  "counts": {"detail_nodes": 623, "diagnostics": 509, "edges": 44, "nodes": 125}
}
```

**Agent → user**

> The capture includes unchanged context as well as changed declarations. I'll select the response and retry responsibilities rather than turn all 125 declarations into a diagram.

This capture matched the [checked-in analysis](analysis/analysis.json) byte-for-byte. The remaining commands use that saved copy. Its merge base is `836feb45599e937f50f0d1e51ce4b791188a8c3c`; its head is `f5ad950742ffe468fa12f959c64246a30afaeb85`. Test paths were excluded.

## 2. Find declarations by path and symbol

**Agent → pr-flow**

```sh
pr-flow map examples/ky-retry/analysis --path source/core/Ky.ts
pr-flow map examples/ky-retry/analysis --symbol retry
pr-flow map examples/ky-retry/analysis --symbol ForceRetryError
```

**pr-flow → agent** ([Ky declarations](walkthrough/map-response.json), [retry helper](walkthrough/map-retry-response.json), [error class](walkthrough/map-error-response.json))

The path query returns 18 compact declarations instead of the entire 125-declaration map. The symbol queries each return one declaration. Records contain IDs, names, owners, status, and before/after source ranges, without syntax trees or fingerprints. For example:

```json
{
  "id": "d5eccb208611f8aeb",
  "kind": "function",
  "label": "#calculateRetryDelay",
  "owner": "typescript:source/core/Ky.ts::Ky::#calculateRetryDelay",
  "status": "changed",
  "before": {"path":"source/core/Ky.ts","line":290,"end_line":352},
  "after": {"path":"source/core/Ky.ts","line":303,"end_line":375}
}
```

**Agent → user**

> The changed response handler is labeled `function_`; its location and owner put it inside `Ky.create`. I'll follow its resolved callees, then inspect the retry policy and request-state helpers by name.

### Recover from an ambiguous symbol

**Agent → pr-flow**

The agent also investigates error construction with [ambiguous-focus.json](walkthrough/ambiguous-focus.json):

```json
{"seeds":[{"symbol":"constructor"}],"depth":0}
```

```sh
pr-flow focus examples/ky-retry/analysis --request examples/ky-retry/walkthrough/ambiguous-focus.json
```

**pr-flow → agent**, nonzero exit ([complete error](walkthrough/ambiguous-focus-response.json)):

```json
{"error":{"code":"ambiguous_selector","message":"Qualify the symbol by path, owner, or an evidence ID","details":{"total":6,"offset":0,"limit":20,"next_offset":null,"candidates":["…"]}}}
```

The excerpt replaces six complete candidate records with `"…"`; the linked error preserves them. Pr-flow has not traversed from every constructor or guessed which one the agent meant.

**Agent → pr-flow**

The candidates identify the error's path. [resolved-focus.json](walkthrough/resolved-focus.json) qualifies the request:

```json
{"seeds":[{"symbol":"constructor","path":"source/errors/ForceRetryError.ts"}],"depth":0}
```

```sh
pr-flow focus examples/ky-retry/analysis --request examples/ky-retry/walkthrough/resolved-focus.json
```

**pr-flow → agent** ([complete response](walkthrough/resolved-focus-response.json))

One declaration matches. Its after range is `source/errors/ForceRetryError.ts:14–29`. The agent can request that source if the error's fields become relevant to the explanation.

## 3. Try relationship traversal

**Agent → pr-flow**

[initial-focus.json](walkthrough/initial-focus.json):

```json
{"seeds":[{"path":"source/core/Ky.ts","symbol":"function_"}],"direction":"callees","depth":1}
```

```sh
pr-flow focus examples/ky-retry/analysis --request examples/ky-retry/walkthrough/initial-focus.json
```

**pr-flow → agent** ([complete response](walkthrough/initial-focus-response.json))

```json
{
  "counts": {"selected_nodes":4,"total_nodes":125},
  "boundary": {"crossing_edges":2,"outside_callees":1,"outside_callers":1},
  "diagnostics": {"total":46,"offset":0,"limit":20,"next_offset":20,"elsewhere_in_selected_files":231,"analysis_total":509}
}
```

The selected declarations are `function_`, `HTTPError`, `ForceRetryError`, and `streamResponse`. The three selected relationships are calls from `function_` to those other declarations. The first diagnostic page includes `Call target unresolved: ky.#fetch` and `Call target unresolved: hook`.

**Agent → user**

> This graph does not establish the retry path. It already reports unresolved private calls and callbacks. I'll select the retry methods explicitly and inspect their source before authoring the flow.

Boundary counts describe resolved relationships crossing the selection. They do not count every unresolved call or establish runtime completeness. Diagnostics are located by source range, not semantic ownership; a selected class can include diagnostics from nested methods.

## 4. Refine by responsibility, then inspect uncertainty

**Agent → pr-flow**

[refined-focus.json](walkthrough/refined-focus.json) selects seven declarations without opaque IDs:

```json
{
  "seeds": [
    {"path":"source/core/Ky.ts","symbol":"function_"},
    {"path":"source/core/constants.ts","symbol":"retry"},
    {"path":"source/errors/ForceRetryError.ts","symbol":"ForceRetryError"},
    {"path":"source/core/Ky.ts","symbol":"#calculateRetryDelay"},
    {"path":"source/core/Ky.ts","symbol":"#retry"},
    {"path":"source/core/Ky.ts","symbol":"#assignRequest"},
    {"path":"source/core/Ky.ts","symbol":"#wrapRequestWithUploadProgress"}
  ],
  "depth": 0,
  "limit": 30
}
```

```sh
pr-flow focus examples/ky-retry/analysis --request examples/ky-retry/walkthrough/refined-focus.json
```

**pr-flow → agent** ([complete response](walkthrough/refined-focus-response.json))

```json
{
  "counts": {"selected_nodes":7,"total_nodes":125},
  "boundary": {"crossing_edges":9,"outside_callees":8,"outside_callers":1},
  "diagnostics": {"total":84,"offset":0,"limit":20,"next_offset":20,"elsewhere_in_selected_files":138,"analysis_total":509}
}
```

The complete response is 4,819 bytes. It retains every selected declaration and relationship; only diagnostics are paginated. Within this selection, the sole resolved declaration relationship is the added call from `function_` to `ForceRetryError`.

**Agent → pr-flow**

[diagnostics-page.json](walkthrough/diagnostics-page.json) repeats the selection with `"diagnostics_offset":20`:

```sh
pr-flow focus examples/ky-retry/analysis --request examples/ky-retry/walkthrough/diagnostics-page.json
```

**pr-flow → agent** ([complete second page](walkthrough/diagnostics-page-response.json))

The page includes these after-revision diagnostics in `source/core/Ky.ts`:

```json
[
  {"path":"source/core/Ky.ts","line":389,"message":"Call target unresolved: this.#calculateRetryDelay","revision":"after"}
]
```

**Agent → user**

> Selecting the methods gives me relevant locations, but does not resolve the private calls between them. I'll use source to support conceptual arrows and check that retry limits still apply.

For raw syntax evidence or diagnostics elsewhere in these files, explicitly request verbose output:

```sh
pr-flow focus examples/ky-retry/analysis --request examples/ky-retry/walkthrough/refined-focus.json --verbose
```

The [complete verbose response](walkthrough/verbose-focus-response.json) remains 165,808 bytes: 121 syntax nodes, 115 syntax edges, and 231 file diagnostics. Neither syntax page is truncated. The 231 file diagnostics include paths reached through owned syntax evidence; the compact diagnostic counts use the selected declarations' own paths. Verbose syntax evidence can therefore cover additional files. The walkthrough does not need this raw output to proceed to source inspection.

## 5. Check what changed and what stayed

**Agent → pr-flow**

```sh
pr-flow source examples/ky-retry/analysis --revision after --path source/core/Ky.ts --start-line 34 --line-count 92
```

**pr-flow → agent** ([response-handling source](walkthrough/source-response-handling.json))

The source recognizes a `RetryMarker` returned by a response hook, then cancels both response bodies and throws `ForceRetryError`. It also shows the operation always being wrapped in `#retry` so that forced errors can enter retry handling.

**Agent → user**

> That supports the response-inspection and release/signaling cards. I'll now compare retry policy before and after to check which safeguards are retained.

**Agent → pr-flow**

```sh
pr-flow source examples/ky-retry/analysis --revision before --path source/core/Ky.ts --start-line 290 --line-count 27
pr-flow source examples/ky-retry/analysis --revision after --path source/core/Ky.ts --start-line 303 --line-count 35
```

**pr-flow → agent** ([before response](walkthrough/source-before-policy.json), [after response](walkthrough/source-after-policy.json))

The before response points to the captured merge base and already contains the increment and limit check. The after response points to the captured head and adds this branch after the limit check, before method eligibility and `shouldRetry`:

```ts
	async #calculateRetryDelay(error: unknown) {
		this.#retryCount++;

		if (this.#retryCount > this.#options.retry.limit) {
			throw error;
		}

		// Wrap non-Error throws to ensure consistent error handling
		const errorObject = error instanceof Error ? error : new NonError(error);

		// Handle forced retry from afterResponse hook - skip method check and shouldRetry
		if (errorObject instanceof ForceRetryError) {
			return errorObject.customDelay ?? this.#calculateDelay();
		}
```

**Agent → user**

> The retry limit is retained behavior, not a new safety mechanism. The new forced-retry path bypasses method eligibility and `shouldRetry` only after that limit has been checked. A useful card title is “Keep the retry limit.”

**Agent → pr-flow**

```sh
pr-flow source examples/ky-retry/analysis --revision after --path source/core/Ky.ts --start-line 389 --line-count 44
pr-flow source examples/ky-retry/analysis --revision after --path source/core/Ky.ts --start-line 485 --line-count 12
```

**pr-flow → agent** ([retry-hook response](walkthrough/source-hooks.json), [request-state response](walkthrough/source-request-state.json))

The returned source shows delay before optional request replacement, followed by `beforeRetry`. A custom forced-retry request is recreated with Ky's managed signal. Request assignment clears cached normalized options and reapplies upload-progress wrapping. The same assignment helper handles requests returned by hooks.

**Agent → user**

> I'll preserve two distinctions: managed-signal rebinding applies to the custom forced-retry request; cache and progress refresh also apply to hook replacements. Before-retry hooks can return a response or stop instead of sending another attempt.

## 6. Author the explanation

**Agent → pr-flow**

```sh
pr-flow style
```

**pr-flow → agent** ([complete guidance](walkthrough/style-response.json))

```json
{
  "format": "native-svg",
  "theme": "dark",
  "defaults": {
    "width": 782,
    "direction": "auto",
    "body_font_size": 14,
    "body_line_height": 21,
    "font": "Mona Sans"
  }
}
```

**Agent → user**

> I'll author seven cards covering response inspection, release and signaling, retry limits, delay and preparation, request-state refresh, hook control, and termination. The retry loop and shortcut branches matter to this explanation. Error-code and cause metadata can stay in the linked source.

The agent writes [story.json](story.json). This card excerpt references captured evidence; its wording is authored by the agent:

```json
{
  "id": "budget",
  "title": "Keep the retry limit",
  "summary": "Check the retry limit before choosing a delay. Forced retries skip method eligibility and shouldRetry.",
  "status": "changed",
  "evidence_ids": ["d5eccb208611f8aeb", "d06d93f03ec2e0b71", "d7a154e26359a3ff5"]
}
```

Every authored edge uses `"kind": "conceptual"`. Pr-flow validates the evidence IDs and renders the story; it does not infer the prose or verify its meaning. Supporting before/after source links go in the companion Markdown, outside the cards.

## 7. Respond to a failed fit

**Agent → pr-flow**

```sh
pr-flow render examples/ky-retry/analysis --request examples/ky-retry/story.json --output artifacts/walkthrough/compact/detail-too-narrow --width 294
```

**pr-flow → agent**, nonzero exit, JSON on stderr ([captured error](walkthrough/render-error.json)):

```json
{
  "error": {
    "code": "diagram_too_wide",
    "message": "Diagram cannot fit at 294 px with readable text and clear labels; use a smaller story or separate overview/detail diagrams"
  }
}
```

**Agent → user**

> The full story cannot fit this column under the renderer's readability constraints. I'll keep its seven cards and nine relationships in a wider detail view. For the inline overview, I'll separately author four cards about requesting a retry, preserving the limit, refreshing request state, and retaining hook control.

The agent writes [overview-story.json](overview-story.json). This is an editorial change by the agent; the renderer does not discard cards or summarize the full story.

**Agent → pr-flow**

```sh
pr-flow render examples/ky-retry/analysis --request examples/ky-retry/story.json --output artifacts/walkthrough/compact/detail --width 782
pr-flow render examples/ky-retry/analysis --request examples/ky-retry/overview-story.json --output artifacts/walkthrough/compact/overview --width 294
```

**pr-flow → agent** ([detail response](walkthrough/render-detail.json), [overview response](walkthrough/render-overview.json))

```json
{"direction":"td","width":782,"height":1079}
```

```json
{"direction":"td","width":294,"height":721}
```

The complete responses name four output files: `diagram.svg`, `diagram.md`, `diagram.json`, and `layout.json`. Paths in those responses belong to this replay. Their contents matched the corresponding checked-in [detail bundle](detail-782) and [overview bundle](overview-294) byte-for-byte.

**Agent → user**

> The explanation is ready: response hooks can force a retry while retaining the retry limit and hook control. Use the [narrow overview](overview-294/diagram.svg) inline and link the [detailed flow](detail-782/diagram.svg) and [source references](detail-782/diagram.md). Static source inspection supports these claims; Ky's application and tests have not been executed here.

Publishing remains the calling agent's responsibility. No GitHub comment or PR update is performed by `render`.

## What improved, and what remains

The agent can now discover declarations by path or symbol, recover from ambiguity, and select seven responsibilities in a 4,819-byte default response. Full syntax evidence remains explicitly accessible. Query changes preserve the analysis ID and evidence IDs; both rendered bundles still match the checked-in diagrams byte-for-byte.

Static resolution remains limited: private calls and callbacks still require source inspection, and source ranges cannot establish semantic ownership of diagnostics. The focused response states that boundary. The renderer still gives generic fit feedback; it does not identify the cards or branches driving the required width.
