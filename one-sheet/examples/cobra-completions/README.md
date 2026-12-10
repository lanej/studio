# Completion descriptions in Cobra

This second workflow trial explains [spf13/cobra#2231](https://github.com/spf13/cobra/pull/2231), a Go change across three production files, one test file, and two documentation files. It tests the compact query interface on a different language and repository from the Ky example. The agent's framing is: **How does the new completion helper preserve existing completion strings, callbacks, and description control?**

The CLI calls below were executed; the explanation and diagram wording were authored by the calling agent. This is a static-source walkthrough, not a recorded autonomous-agent session or a claim that Cobra's application or tests ran. The saved [analysis](analysis/analysis.json) excludes tests and captures merge base `17b6dca2ffaf6113cbd1cf433ec988fa7d63c6f3` and head `19e833b707690eb0a6db5abee6ae5c6038b5a527`. Its map has 291 declarations, 120 relationships, and 2,495 diagnostics.

![Full-column explanation of described completion strings entering provider and built-in paths, collecting results, and retaining description control.](preview-782.png)

Inspect the [default five-card explanation](diagram-782/diagram.svg), [source links](diagram-782/diagram.md), [authored story](story.json), and [layout](diagram-782/layout.json). The default export uses the full 782px desktop PR column. The [526px explanation](diagram-526/diagram.svg) and separately authored [294px overview](overview-294/diagram.svg) remain available for narrower columns. The PNG previews are screenshots of those actual SVGs in headless Chromium.

## Discover and focus

Run from the repository root. Build the CLI first; `one-sheet` below denotes `target/debug/one-sheet`. A fresh capture uses `one-sheet analyze https://github.com/spf13/cobra/pull/2231 --output artifacts/cobra-2231/analysis`; the remaining queries use the checked-in capture and never fetch or reparse it.

```sh
one-sheet map examples/cobra-completions/analysis --path completions.go --status changed
one-sheet map examples/cobra-completions/analysis --symbol CompletionWithDesc
one-sheet focus examples/cobra-completions/analysis --request examples/cobra-completions/queries/initial-focus.json
```

The [filtered map](queries/changed-completions.json) finds six changed declarations, including the file's module record. The new helper is `added`, so the separate [symbol lookup](queries/helper.json) finds it. Filtering only for `changed` would miss the addition.

The [initial request](queries/initial-focus.json) starts at the helper and traverses one caller level. The [3,947-byte response](queries/initial-focus-response.json) contains the helper, `getFlagNameCompletions`, and `Command.getCompletions`, with two resolved call relationships. It does not find every source-level caller: the new use inside the help callback is visible in the [after source](queries/after-help.json) but is absent from this selected graph. These arrows cannot be treated as complete runtime flow.

```sh
one-sheet map examples/cobra-completions/analysis --symbol InitDefaultHelpCmd
one-sheet map examples/cobra-completions/analysis --path command.go --status changed
one-sheet map examples/cobra-completions/analysis --symbol Command.InitDefaultHelpCmd
one-sheet focus examples/cobra-completions/analysis --request examples/cobra-completions/queries/focus.json
```

The [unqualified method lookup](queries/missing-method.json) returns no records. The [path query](queries/changed-command.json) reveals the receiver-qualified label; the [qualified lookup](queries/qualified-method.json) finds it. The agent then explicitly selects the helper, fixed provider, built-in producers, collector, and unchanged output loop. That [six-declaration response](queries/focus-response.json) is 4,766 bytes; it returns the first 20 of 167 diagnostics within selected ranges and reports the next offset. Counts and diagnostic ranges do not establish semantic ownership or analysis completeness.

## Check the contract in source

```sh
one-sheet map examples/cobra-completions/analysis --symbol Completion
one-sheet source examples/cobra-completions/analysis --revision before --path completions.go --start-line 117 --line-count 27
one-sheet source examples/cobra-completions/analysis --revision after --path completions.go --start-line 120 --line-count 39
```

The [alias lookup](queries/missing-alias.json) returns zero records. The [after source](queries/after-contract.json) nevertheless contains `type Completion = string`: the Go extractor does not represent this alias as a selectable declaration or emit a specific omission diagnostic. An empty map result is evidence about this capture's representation, not proof that a symbol is absent from the code.

The [before contract](queries/before-contract.json) returns strings and directives. The after contract names the strings `Completion` and adds `CompletionWithDesc`, which concatenates the choice, a TAB, and the description. `FixedCompletions` still returns its supplied choices and directive through its callback. The alias preserves string type identity; this source inspection does not establish compilation or downstream compatibility for arbitrary consumers.

The agent verifies the remaining claims with the following paired source queries. Each linked JSON response records the captured SHA, exact range, source text, and immutable GitHub URL.

| Responsibility | Before | After | Observation |
| --- | --- | --- | --- |
| Help producer | [command.go:1275–1293](queries/before-help.json) | [command.go:1275–1293](queries/after-help.json) | Replaces TAB formatting with the helper. |
| Collector | [completions.go:478–556](queries/before-collector.json) | [completions.go:494–572](queries/after-collector.json) | Uses the helper for subcommands and still appends callback results with their directive. |
| Flag producer | [completions.go:565–611](queries/before-flags.json) | [completions.go:581–627](queries/after-flags.json) | Uses the helper for long and shorthand flag descriptions. |
| Output loop | [completions.go:208–283](queries/before-output.json) | [completions.go:224–299](queries/after-output.json) | Keeps description stripping and directive emission. |

For example, retrieve the output loop with:

```sh
one-sheet source examples/cobra-completions/analysis --revision before --path completions.go --start-line 208 --line-count 76
one-sheet source examples/cobra-completions/analysis --revision after --path completions.go --start-line 224 --line-count 76
```

## Author and render

Every edge in [story.json](story.json) is `conceptual`: the diagram explains data passing through responsibilities rather than claiming the static graph resolves every callback. The first card's string-alias statement is supported by the explicit source query above; the alias has no declaration evidence ID. Source inspection also supports the context card: the output loop is retained, not introduced by this PR.

```sh
one-sheet render examples/cobra-completions/analysis --request examples/cobra-completions/story.json --output /tmp/cobra-detail
one-sheet render examples/cobra-completions/analysis --request examples/cobra-completions/overview-story.json --output /tmp/cobra-overview --width 294
```

Use fresh output directories. The [default render](queries/render-default.json) uses 782px. The [526px render](queries/render-526.json) is 526×892px. Trying that same story at 294px returns the captured [fit error](queries/render-294.json). The agent separately authors a three-card overview, which [renders at 294×628px](queries/render-overview.json). The renderer does not shorten the explanation or discard evidence itself.

## What this trial changes about the next priority

Compact responses and source locations let the agent keep the working selection small. The remaining difficulty is knowing what the evidence omits: receiver-qualified method labels require discovery, a Go type alias has no selectable record or specific omission diagnostic, and traversal misses a helper use that source inspection reveals. Improve lookup guidance and declared analysis capabilities before treating larger resolved graphs or additional layout controls as the next requirement. This one case demonstrates those gaps; it does not establish query efficiency across languages or repositories generally.

Cobra source excerpts and derived evidence retain their [Apache 2.0 license](COBRA-LICENSE.txt).
