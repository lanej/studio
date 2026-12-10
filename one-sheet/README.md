# OneSheet

Source-backed change understanding for agent-authored explanations and diagrams.

The Rust CLI captures declarations, relationships, and source evidence from Python, Go, Rust, TypeScript, and TSX. The agent supplies the framing, selects evidence, and authors a focused explanation. OneSheet renders the authored story; the agent handles GitHub posting.

Studio, Indie, and Producer can use OneSheet for evidence and rendering. The calling agent writes the explanation, and Publisher handles authorized PR publication and delivery. See the [Studio workflow](../docs/pr-evidence.md) for integration and [migration guidance](MIGRATION.md) for existing installations and captures.

## Quick start

Build with Rust and a C toolchain for the bundled Tree-sitter parsers. From the Studio root, run `just install-one-sheet` to install into the Studio prefix. From this directory, `cargo install --path . --locked` installs directly into Cargo's bin directory. Capturing a PR requires Git and authenticated [GitHub CLI](https://cli.github.com/) access. A saved analysis can be rendered offline without Git or a source cache.

```sh
gh auth login
cargo install --path . --locked
one-sheet analyze https://github.com/OWNER/REPO/pull/123 --output ./analysis
one-sheet map ./analysis --kind nodes
one-sheet map ./analysis --kind edges
```

`analyze` saves schema version 5 in `analysis/analysis.json`. It returns the analysis ID, captured revisions, declaration change counts, and available queries. The map includes unchanged context across supported files, beyond the changed files. Detailed syntax evidence stays available for focused queries.

Add `--include-tests` to include test paths, including `__tests__`, Go `_test.go`, and TypeScript `.test.ts[x]` or `.spec.ts[x]` files. Filtering follows paths; embedded Rust test modules remain included.

## Explore, focus, refine

Give the agent the problem framing, then discover evidence by path or symbol:

```sh
one-sheet map ./analysis --path src/example.rs --status changed
one-sheet map ./analysis --symbol handle_request
```

Select by exact path and symbol, or use declaration IDs from the map:

```sh
one-sheet focus ./analysis --request - <<'JSON'
{
  "seeds": [{"path":"src/example.rs","symbol":"handle_request"}],
  "direction": "both",
  "depth": 1
}
JSON
```

The compact result includes selected declarations, relationships, before/after source ranges, paginated diagnostics within those ranges, and boundary counts. Use `--verbose` for raw records, syntax evidence, and file diagnostics. Refine the request with `include`, `exclude`, `direction`, or `depth`. Traversal follows statically resolved calls and JSX component references. Each request stands alone; one-sheet keeps no conversational state.

Read the captured source behind the evidence:

```sh
one-sheet source ./analysis --revision after --path src/example.rs --start-line 10 --line-count 40
one-sheet style
```

The agent uses this evidence to author a selective conceptual diagram. OneSheet does not interpret natural-language focus requests or call a model.

See the [agent/tool walkthrough](examples/ky-retry/walkthrough.md) for executed queries against a real PR, an unresolved traversal, source verification, and the agent's response to a diagram that cannot fit.

The [Cobra completion walkthrough](examples/cobra-completions/README.md) repeats the workflow on a multi-file Go change, including source-backed recovery from missing type and caller evidence.

## Query contract

Normal command output is JSON on stdout. Errors return a nonzero exit status and JSON on stderr:

```json
{"error":{"code":"unknown_ids","message":"...","details":{"unknown_ids":["..."]}}}
```

`details` is optional. Help and version output use conventional text.

| Command | Options and defaults |
| --- | --- |
| `analyze URL` | `--output one-sheet-analysis`; optional `--include-tests` |
| `map DIR` | `--kind nodes\|edges` (default `nodes`), `--offset 0`, `--limit 200` (maximum 1,000); exact `--path`, `--symbol`, `--status`; `--verbose` |
| `focus DIR` | Required `--request FILE` or `--request -` for stdin; `--verbose` |
| `source DIR` | Required `--revision before\|after`, `--path PATH`; `--start-line 1`, `--line-count 80` (maximum 400) |
| `render DIR` | Required `--request FILE\|-` and `--output DIR`; `--width 782`, `--direction auto\|lr\|td` |
| `style` | Native SVG story template and guidance; `--format mermaid` retains Mermaid guidance |

Map responses provide `next_offset` for pagination. Filters apply before pagination. Node status filters apply to declarations; edge status filters apply to relationships. On edge queries, path/symbol filters match either endpoint's declaration. Filters are conjunctive; path and symbol must match together in the same revision.

Compact node records contain `id`, `kind`, `label`, `owner`, `status`, and nullable `before`/`after` source ranges (`path`, `line`, `end_line`). Compact edges retain IDs, endpoints, kind, label, status, and before/after source evidence, omitting raw syntax contributors. Existing consumers of raw node fields should add `--verbose`; for example, compact `node.after.path` corresponds to verbose `node.after.source.path`. The saved analysis schema and evidence IDs do not change. Focus requests accept these JSON fields:

| Field | Behavior |
| --- | --- |
| `seeds` | Required array of declaration IDs or selectors; starts traversal |
| `include` | Additional IDs or selectors; defaults to `[]`; does not expand traversal |
| `exclude` | IDs or selectors to omit and block during traversal; defaults to `[]` |
| `direction` | `callers`, `callees`, or `both` (default) |
| `depth` | Relationship traversal distance; defaults to `1` |
| `limit` | Selected declaration limit; defaults to `100`, maximum `1000` |
| `diagnostics_offset`, `diagnostics_limit` | Compact diagnostic pagination; defaults to `0`, `20`; maximum limit `1000` |
| `reference_offset`, `reference_limit` | Receiver/callback context pagination; defaults to `0`, `20`; maximum limit `1000` |
| `detail_offset`, `detail_limit` | Syntax node pagination; defaults to `0`, `200`; maximum limit `1000` |
| `detail_edge_offset`, `detail_edge_limit` | Independent syntax edge pagination; defaults to `0`, `200`; maximum limit `1000` |

Selectors accept `path`, `symbol`, and optional `owner`; at least a nonempty path or symbol is required. `symbol` matches the displayed declaration `label`, not a fuzzy query or extractor-internal symbol key. Constraints must match together in either revision. A path-only selector selects all declarations in that file. IDs and selectors can be mixed and are deduplicated before traversal. A symbol matching multiple declarations returns `ambiguous_selector` with compact `candidates`, `total`, `offset`, `limit` (20), and `next_offset`. Qualify it by path/owner or use a candidate ID. To page candidates, repeat the selector with `offset` set to `next_offset`; no traversal occurs until it resolves uniquely. Unmatched selectors, unknown IDs, and conflicting selections return actionable errors. Oversized selections return counts and a refinement error instead of truncating declarations. Compact `diagnostics` contains `records`, `total`, `offset`, `limit`, and `next_offset`, plus `elsewhere_in_selected_files` and `analysis_total` counts. Entries are sorted by revision, path, line, and message. Only diagnostics with a known revision and a line inside a selected range enter the page. Diagnostics with unknown revisions remain in file/global counts. An empty selection has no local entries but retains the analysis-wide count. Range membership is not semantic ownership: selecting a class can include nested method diagnostics. Boundary counts cover resolved calls and references crossing the selection, not unresolved calls or runtime completeness.

With `--verbose`, syntax evidence returns `total_nodes`, `offset`, `limit`, and `next_offset` for node pages. Edge pages return `total_edges`, `edge_offset`, `edge_limit`, and `next_edge_offset`. Enumerate both: an edge's endpoints can appear on other node pages. Verbose diagnostics retain the original unpaginated file list, including files reached through selected-owned syntax evidence (which may extend beyond compact selected-declaration paths). Detail pagination fields only affect verbose output; diagnostic pagination fields only affect compact output.

References remain stable within an analysis. `before` means the captured merge base; `after` means the captured PR head. Queries do not fetch or reparse, even after the PR advances. Choose a new output directory to capture again; existing analyses cannot be overwritten.

Source excerpts include immutable GitHub URLs and use the shared Git cache. They preserve original newline sequences; empty files support a request starting at line 1. Removing that cache makes source retrieval fail explicitly with `source_unavailable`. Map and focus queries still use the saved analysis.

## Receiver and callback context

`focus` includes a separately paginated `reference_context` section in both compact and verbose responses. It records source expressions, owning declarations, before/after revisions, possible declaration candidates, supporting reference IDs, and uncertainty. These facts help an agent investigate receiver calls and explicit callback handoffs; they are not resolved call edges or proof that code executes. Candidate IDs can seed another focus request. Cite the inspected declaration or syntax evidence in diagrams, rather than using reference-context IDs as renderer evidence.

All five supported languages capture receiver-member references, explicit field initialization, and direct callback pass/store/invocation patterns. Python follows explicit constructor arguments and instance fields; Go follows concrete composite literals and concrete function result annotations; Rust follows struct initialization, inherent functions and explicit function items/pointers; TypeScript and TSX follow `this` members, `new` assignments and class field initializers. A bare TypeScript method reference does not establish preserved `this` binding; its source expression distinguishes it from `.bind(this)`.

The query includes facts owned by selected declarations plus up to two support hops for a direct handoff. It does not select candidate declarations, traverse arbitrary callback propagation, or change resolved boundary counts. Excluded declaration owners are omitted from contextual records. Records are paginated with `reference_offset` and `reference_limit`; inspect `next_offset` rather than treating the first page as complete. Supporting IDs can refer to another page.

Shadowing, conflicting writes, decorators, duplicate definitions, inheritance and dynamic dispatch can prevent target association while leaving source context available. Explicit local constructor parameter storage can still provide source handoff context for inherited classes, without establishing which method executes. Closure expressions may be recorded as arguments, but captured receivers and closure scheduling are not inferred. External packages, dynamic factories without concrete supported type evidence, variadic forwarding, interface/trait dispatch and general points-to analysis remain outside this capability.

Schema-5 captures persist these facts, so focus works without Git, a source cache, or network access. Schema-3/4 captures retain their existing identities and operations; `reference_context.available` is `false` with recapture guidance. On a new capture, an available empty result means no supported context was found. See the [five-language acceptance output](examples/reference-context/README.md) and [HTTPX replay](examples/httpx-connection-resets/README.md).

## External interactions

Represent an HTTP call as a connection. Keep a local block only when it explains a distinct decision, transformation, state change, orchestration, or outcome beyond that connection. Before publishing, ask: “Does each block explain something its connections do not already communicate?” `one-sheet style` supplies the rule, review checks, and a concrete redundant/improved example. This is an authoring judgment: the renderer preserves the authored topology and does not rename or remove blocks automatically.

Keep the local behavioral flow and add compact external participants on the same diagram. Optional flat groups can name the owning service. A participant represents a remote system; the existing `external-service` icon can still mark a local step that makes a request. The author supplies the architectural framing, not a complete system map.

```sh
one-sheet map ./analysis --kind interactions --status added
```

This paginated query returns HTTP call-site candidates with existing evidence IDs, before/after source ranges, detector names, methods when known, and destinations classified as `literal` or `expression`. Destination text preserves the source expression, including quotes; it is not evaluated. Import aliases are recognized, while shadowed names, wrappers, request builders, and client instances do not establish an interaction. A dynamic fetch input may be a Request object, so its method remains unknown unless an explicit method is established.

| Language | Direct APIs recognized |
| --- | --- |
| Python | Imported `requests` / `httpx`: `get`, `post`, `put`, `patch`, `delete`, `head`, `options` |
| Go | Imported `net/http`: `Get`, `Head`, `Post`, `PostForm` |
| Rust | `reqwest::get`, including explicit imported aliases |
| TypeScript / TSX | Unshadowed global `fetch`, default `node-fetch` imports, imported Axios verb methods |

Filters and pagination use the same map arguments. `--path` matches source paths; `--symbol` matches the call label, such as `http.get`. Interaction status follows the presence and change of HTTP evidence, so changing a binding from a local client to Axios can add an HTTP candidate even if the call text is unchanged. Static recognition does not prove that a request executes, resolve an expression to an endpoint, or identify its owning service. Unresolved code-call diagnostics remain visible.

New captures use analysis schema 5 and retain HTTP facts so interaction queries run without Git, source cache access, or network. Schema-3 captures remain readable by existing queries and rendering; interaction queries return `interaction_evidence_unavailable` and request recapture, rather than claim no interactions exist. All supported schema versions retain analysis identity validation.

Stories can add `kind: "participant"` to nodes, and optional `status` and `evidence_ids` to connections. Connections remain `kind: "conceptual"` when authored to explain communication, even if they cite a detected call. Edge status appears in arrow color and accessible descriptions, without a visible status prefix; citations appear in Markdown source links, SVG descriptions, and layout metadata. Existing stories need no migration. `one-sheet style` includes a complete interaction template.

Use `http_method: "GET"` with `label: "/availability"` to render a method pill beside the path. Method colors identify HTTP verbs independently of the arrow's change-status color. HTTP methods accept 1–20 uppercase ASCII letters or hyphens. Ordinary `role: "flow"` arrows can omit a label; branch outcomes still require one. Keep edge text for information the destination card does not already say.

See the [worked service-interaction example](examples/service-interactions/README.md) and saved outputs for every supported language. Messaging, configuration-based topology resolution, cross-repository discovery, runtime traces, and full C4 notation are outside this version; other interactions can still be authored.

## GitHub diagrams

Start with `one-sheet style` for the JSON story template. Use the captured `analysis_id` and evidence IDs from map or focus queries. Write behavioral titles and explanations. Include a short source excerpt when its exact syntax helps connect the behavior to the PR; keep full diff presentation in GitHub. Conceptual nodes can omit evidence IDs.

```sh
one-sheet render ./analysis --request story.json --output ./diagram
```

The output directory contains:

- `diagram.svg`: dark diagram with accessible labels.
- `diagram.md`: image reference and immutable before/after source links outside the cards.
- `diagram.json`: authored story, ready for revision.
- `layout.json`: inspectable geometry, chosen direction, and rendering metadata.

The SVG has no visible diagram title, so the surrounding PR heading or fold can provide its label. The story title remains in accessible SVG metadata and Markdown alt text.

Rendering refuses to overwrite these files. Publish the SVG and replace the Markdown's relative image reference before posting.

Native Rust Dagre handles layout; bundled Mona Sans matches GitHub's font. SVG glyph outlines preserve 14px body text without installed fonts or external requests. Rendering requires no Node.js or browser. Font licensing and provenance live in [assets/fonts](assets/fonts/PROVENANCE.md). `one-sheet style` also includes the font license notice.

Auto layout favors left-to-right for small stories when readable cards fit; larger or grouped diagrams use top-down. It compares readable layouts for compact height, and puts status labels beside titles when space permits. The default 782px export uses the full measured desktop GitHub PR content column. Use `--width` to target narrower columns, including measured widths of 294, 350, and 526px. Connection labels use 14px text with 21px line spacing. External participant widths are capped at 240px, and layout can stack content when side branches do not fit. Static SVGs do not reflow, so choose a width before posting. Oversized stories fail with refinement guidance instead of shrinking text or dropping content. Use the full-column explanation inline when it fits; author a compact overview for narrower columns or larger stories.

Cards accept an optional semantic `role`: `logic` (code square), `decision` (diamond), `database` (cylinder), `external-service` (server), or `delay` (clock). The calling agent assigns the role from its source-supported explanation; one-sheet does not infer or verify it. Omitting the field gives steps a generic code-square icon and participants a server icon; explicit roles override those defaults. Icons use a neutral color beside the title, while status labels and borders continue to communicate changes. Give decision branches meaningful edge labels. Role descriptions remain available in SVG accessibility text and Markdown alt text; saved story and layout files retain the role, and layouts include icon bounds.

```json
{"id":"budget","role":"decision","title":"Retry limit reached?","summary":"Choose whether another attempt is allowed."}
```

The native renderer embeds fixed 16px SVG paths from [GitHub Octicons](assets/icons/PROVENANCE.md), including the decision diamond and package icon for group headings. Requests cannot supply custom SVG or icon URLs. The bundled MIT notice is included in icon-bearing SVGs. All cards and group headings have icons; group headings use 16px type. See the [Ky role example](examples/ky-retry/README.md#semantic-roles) for decisions, delays, and an external request.

Text fields support backtick-delimited inline code for function and type references, including titles, summaries, group headings, and edge labels. Inline code uses the same GitHub-compatible syntax palette as excerpts. The grammar comes from cited source evidence (including excerpt citations), or a single-language capture; mixed or unknown contexts use generic reference styling. Short fragments use best-effort lexical colors for call syntax and identifier case, not inferred semantic types or runtime targets. Coloring preserves the original shaped glyphs, widths, and wrapping. The renderer uses bundled Monaspace Neon with a subtle background at the surrounding text size. Both shaping and padding participate in wrapping and edge-label placement. A code span is indivisible; a name that cannot fit returns the existing fit error. Matching runs of backticks can contain shorter literal runs, a backslash escapes a prose backtick, and unmatched delimiters remain literal. Line breaks inside a matched span become spaces. Other Markdown and HTML are not interpreted. Accessible descriptions retain display text without code delimiters, and the canonical story retains the authored markup.

```json
{"id":"client","title":"Call `Client`","summary":"Use `client.send()` and inspect `Response`."}
```

Edges accept an optional reader-facing `role`: `flow` (solid arrow), `branch` (solid arrow with a required outcome label), `retry` (a return connection), or `reference` (dotted open arrow). Retry targets and cycles come from the authored topology; the renderer routes those connections and never adds a loop. The independent `kind` field retains static evidence provenance in saved requests, layout metadata, and SVG descriptions. Omitting edge roles preserves the previous evidence-based dash patterns. Plain stories without inline markup or semantic edge roles retain their existing rendering.

```json
{"from":"budget","to":"attempt","role":"branch","kind":"conceptual","label":"retry allowed"}
```

A card can also contain one optional `excerpt` below its explanation:

```json
{
  "id": "budget",
  "title": "Keep the retry limit",
  "summary": "Check the limit before choosing a forced retry delay.",
  "excerpt": {
    "evidence_id": "d5eccb208611f8aeb",
    "revision": "after",
    "start_line": 306,
    "text": "\t\tif (this.#retryCount > this.#options.retry.limit) {\n\t\t\tthrow error;\n\t\t}\n"
  }
}
```

Copy excerpt text from a pinned `source` query, usually choosing 1–3 source lines on selected cards. The evidence ID resolves the file and captured revision; a terminal newline does not add a source line. The renderer validates the evidence ID, revision availability, and line range, then generates the file/line caption and immutable citation. The excerpt need not repeat its ID in the card's `evidence_ids`. Rendering stays offline: **the text is supplied by the agent, and literal agreement with source is not checked**. That boundary is recorded in Markdown and layout metadata as `text_verified: false`.

The code panel preserves raw text in the canonical story and accessible descriptions, including literal backticks. For display it removes common indentation, expands tabs at four-column stops, and soft-wraps long lines at 14px without truncation. Continuation markers are visual annotations; layout metadata retains each display line's original source line. Excerpts must be nonempty and at most 4,000 bytes. Existing character/direction restrictions still apply; CRLF, newlines, and tabs are supported. Excerpts use GitHub-compatible syntax colors for Python, Go, Rust, TypeScript, and TSX, inferred from the cited path. Highlighting is best effort for incomplete snippets; unsupported file types stay plain. Colors are embedded in the SVG, and layout metadata records the language and byte ranges for each colored span. Before/after pairs remain outside this version. An Octocat badge shows the shortest unambiguous file path and cited lines, such as `Ky.ts:306–308`. Matching GitHub links appear immediately below the image; the longer evidence list is expandable. Badges link directly when the SVG is opened as a document; embedded SVG images are not interactive. Full paths, revisions, and ranges remain in accessible text and layout metadata. See the [Ky excerpt example](examples/ky-retry/README.md#source-excerpts).

Optional status labels and borders distinguish added, removed, changed, and context elements. Relationship kinds distinguish calls, JSX references, invocation containment, and conceptual connections. Static relationships do not prove runtime execution order.

Labels support left-to-right text covered by bundled Mona Sans, including accented characters. Unsupported glyphs, right-to-left text, and directional controls return explicit errors. For native GitHub Mermaid instead, use `one-sheet style --format mermaid`. Check the published image in GitHub; local rendering does not establish GitHub compatibility.

## Analysis boundaries

OneSheet executes no analyzed source and needs no target-language runtime or application dependencies. It does not expand macros, run build scripts, or analyze Jinja. It includes no model provider, MCP server, or publishing command.

- **Python:** conservative direct references; limited dynamic rebinding, methods, decorators, and nested closure semantics.
- **Go:** direct functions within the same directory and package; unresolved methods, types, build selection, and external imports.
- **Rust:** same-file functions, inline modules, and explicit inherent associated functions; unresolved cross-file/crate imports, traits, types, `cfg`, and macros.
- **TypeScript / TSX:** `.ts` and `.tsx` declarations include functions, named arrows, classes, interfaces, and type aliases.
  Relative named/default imports resolve conservatively. JSX component references remain distinct from calls; intrinsic tags imply no runtime call.   Dynamic member dispatch, namespace imports, re-exports, and `tsconfig` aliases remain unresolved.

Tree-sitter grammar versions determine syntax support. Whitespace, comments, and Python docstrings do not create changes. Equivalent literal spellings, such as quote choices, can still appear as changes. Diagnostics identify unresolved references, unsupported semantics, and omissions. An omitted file in either revision stays out of comparison, including renamed counterparts.

Unicode paths are supported; non-UTF-8 paths produce diagnostics. Python honors supported encoding declarations; unsupported encodings and invalid bytes produce diagnostics. Other source files require UTF-8.

Acquisition caps each source file at 1 MB and each snapshot at 20 MB. Exceeding the snapshot limit aborts analysis. Saved analyses have a 256 MB limit. Syntax errors or syntax-tree nesting beyond 256 levels omit the file with a diagnostic.

Batched Git reads deduplicate blobs across revisions. Bare repositories share an exclusively locked cache at `$XDG_CACHE_HOME/pr-flow/repos`, or `~/.cache/pr-flow/repos` by default.

## Development

```sh
cargo test --locked
cargo fmt --check
cargo check --locked
cargo clippy --locked --all-targets -- -D warnings
```

Run each supported language through capture, queries, and native rendering:

```sh
cargo test --locked --test acceptance
ONE_SHEET_ACCEPTANCE_OUTPUT=examples/acceptance cargo test --locked --test acceptance
```

The second command regenerates [inspectable CLI JSON and diagrams](examples/acceptance) from [source fixtures](tests/fixtures/acceptance). These synthetic captures use real local Git with mocked GitHub and fetch transport. They do not capture live GitHub PRs. Rendering runs after capture with GitHub access blocked. CI runs these acceptance tests and uploads the `language-acceptance-output` artifact.

The real Mermaid renderer check is ignored by default. It requires installed shared dependencies: `ONE_SHEET_MERMAID_BUNDLE` and `ONE_SHEET_PLAYWRIGHT_MODULE`. Set `ONE_SHEET_NODE` to override the default `node` executable. The check downloads no dependencies.

```sh
cargo test --locked --test style -- --ignored
```
