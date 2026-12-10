# Check availability before quoting

This controlled example shows Checkout gaining an Inventory HTTP dependency before its existing Pricing request. The local behavioral flow stays primary, inside an optional Checkout service group. Octicons identify every card and the larger Checkout group heading. Compact Inventory and Pricing participant cards explain the service boundary; one labeled arrow per interaction is enough. The new connection carries a green arrow and source evidence, without implying that Inventory itself was deployed by this PR.

![Checkout adds an Inventory lookup before fetching a Pricing quote.](preview-782.png)

Inspect the [782px SVG](python/diagram-782/diagram.svg), [526px SVG](python/diagram-526/diagram.svg), [source references](python/diagram-782/diagram.md), [authored story](python/story.json), and [geometry](python/diagram-782/layout.json).

These are source-only fixtures written for OneSheet, not a deployed service or a real GitHub PR. Their illustrative `pr-flow-fixture/interactions` URLs and commit hashes establish output shape, not live source links. The source snapshots live under [tests/fixtures/interactions](../../tests/fixtures/interactions). The fixture applications are not executed and no HTTP requests are made. The author chooses service names, narrative, and topology; detection only identifies supported call sites and their captured source ranges.

HTTP verbs appear as colored pills beside paths, while arrow color communicates change status. Ordinary flow arrows omit redundant labels; full statuses remain in accessible descriptions and metadata.

## Why these blocks belong

“Check availability” explains the new Inventory lookup before quoting. “Return quote” explains the local outcome supplied by the existing Pricing connection. The fixtures return that Pricing response in every language; they are intentionally small source examples rather than deployed applications.

| Redundant explanation | Improved explanation |
| --- | --- |
| A “Fetch price” block beside `GET /quote → Pricing API` repeats the same request. | “Return quote” states the local outcome; the connection explains where its data comes from. |

The review question is: **Does each block explain something its connections do not already communicate?** A request step remains useful when it explains a new prerequisite, orchestration, or another responsibility. Detection candidates are not a required list of nodes, and titles such as “Fetch” are not prohibited. The renderer preserves the author’s nodes, titles, and connections; semantic redundancy is reviewed during authoring.

## Supported-language outputs

| Language | Saved candidates | Diagram | Authored story |
| --- | --- | --- | --- |
| Python | [HTTP evidence](python/interactions.json) | [SVG](python/diagram-782/diagram.svg) | [Story](python/story.json) |
| Go | [HTTP evidence](go/interactions.json) | [SVG](go/diagram-782/diagram.svg) | [Story](go/story.json) |
| Rust | [HTTP evidence](rust/interactions.json) | [SVG](rust/diagram-782/diagram.svg) | [Story](rust/story.json) |
| TypeScript | [HTTP evidence](typescript/interactions.json) | [SVG](typescript/diagram-782/diagram.svg) | [Story](typescript/story.json) |
| TSX | [HTTP evidence](tsx/interactions.json) | [SVG](tsx/diagram-782/diagram.svg) | [Story](tsx/story.json) |

## Reproduce

Each language has a saved schema-4 capture. Queries and rendering require neither Git nor a source cache:

```sh
one-sheet map examples/service-interactions/python/analysis --kind interactions --status added
one-sheet render examples/service-interactions/python/analysis --request examples/service-interactions/python/story.json --output /tmp/checkout-interactions --width 782
```

To regenerate the controlled captures and inspectable output bundles, run the acceptance checks with an export directory:

```sh
ONE_SHEET_INTERACTIONS_OUTPUT=examples/service-interactions cargo test --test interactions
```

The tests exercise the public Rust capture API and the actual CLI query/render commands for each language. They also cover missing detection in legacy captures, aliases and shadowing, dynamic destinations and fetch methods, interaction status changes through imports, pagination, invalid evidence, and identity tampering. The PNG preview is a screenshot of the actual Python SVG rendered in headless Chromium. A 294px view either preserves the whole authored story or returns the normal fit error; it never removes participants automatically.
