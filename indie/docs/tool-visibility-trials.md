# Tool visibility in Studio Lead

## Inspect a search request

Open a one-session diagnostic with [pi-context-view 0.9.0](https://pi.dev/packages/pi-context-view).

```sh
indie lead -- -e npm:pi-context-view@0.9.0
```

Ask an ordinary search question such as “Find where the intake service writes queue files.” After the turn, run `/context injections`. Find the search tool in **Latest Request** and open its row to see the declaration and argument schema. Use the tool card or transcript to see the call that actually ran. A follow-up request can carry a different tool set after a model switch or tool discovery, so compare the same turn when investigating a surprising choice. If the model called the shell despite an available search declaration, the transcript supplies the evidence of that choice.

On Studio `e407139`, the pinned extension opened both views below against the bundled Pi 1.8.0. The prompt was identical for two model IDs that select Studio’s Claude and GPT dialects. Both used the same scripted local Chat Completions transport. The loopback request captured the full declarations and the assistant calls were retained in the transcript. Both search calls found the fixture file.

| Studio dialect | Exposed declaration | Call in the trial |
| --- | --- | --- |
| Claude | `Grep` requires `pattern`. Options include `path`, `glob`, `output_mode`, and context and match controls. | `Grep(pattern="write queue files", output_mode="content")` |
| GPT | `rg` requires `pattern`. Options are `path`, `glob`, `ignore_case`, `fixed_strings`, `context`, and `limit`. | `rg(pattern="write queue files")` |

Keep the pinned extension available as an optional developer diagnostic. Its latest-request view answers what Studio exposed. The scripted calls establish that both contracts and executions work. Real provider choice and transport-specific behavior remain separate questions.

## Deferred C4 pilot

The trial used the same disposable checkout, the GPT dialect, and the prompt “Show me the container boundaries in this repo.” The deferred arm loaded Studio into the same Pi host with one override for `show_diagram` and enabled Pi’s native `tool_search`. The scripted provider sent the user’s wording as the discovery query. Pi found and activated the tool on the next model request. Both arms rendered the expected intake service, queue directory, job runner, and relationships from the fixture.

| Initial exposure | Architecture declaration on the first request | First request tool JSON for an ordinary edit | Requests to produce and acknowledge the C4 result |
| --- | --- | ---: | ---: |
| Direct | `show_diagram` | 15 declarations, 21,274 bytes | 2 |
| Deferred | `tool_search` | 15 declarations, 19,573 bytes | 3 |

The remaining initial tool names matched across arms, including direct `read`, `apply_patch`, `shell_command`, and `rg`. Deferring the inspector saved 1,701 serialized bytes (8.0%) and added one round trip when the inspector was used. Bytes here measure only the provider’s serialized tool array, independent of billed tokens.

This pilot retained direct declaration by default. The fixture established native discovery, invocation, and rendering for a known case. The decision to search, the supplied architecture, and the resulting accuracy came from the script. A real model’s ability to notice that it should search, infer the architecture, and use the tool correctly would determine whether the smaller initial schema was worth the extra round trip.

## Reproduce

Run [the native fixture](../acceptance/tool-visibility.ts) with Bun after installing the checkout’s locked dependencies. This runs both dialect searches and the direct/deferred comparison without the third-party package.

```sh
bun acceptance/tool-visibility.ts --output /path/to/captures
```

To include the inspector check, unpack the [pinned public package](https://registry.npmjs.org/pi-context-view/-/pi-context-view-0.9.0.tgz) into a disposable directory and pass its `package` directory as `--context-package /path/to/package`. The fixture seeds the disposable Pi package cache and launches with the same pinned npm reference as the one-session command. It uses a local provider and its own agent directory and passes no provider credentials to the terminal. The output contains request declarations, retained calls, and native captures. Review any context captures from real sessions before sharing them because they can contain prompts and other request contents.

## Matched benchmark

Run `bun acceptance/tool-visibility.ts` from Indie. Both arms launch the same GPT-style lead against the same scripted loopback Chat Completions route with Code Mode enabled. Each reads the runner file, then renders the same C4 diagram. The deferred arm selects the fixture route through `lead.tools.tool_search_routes`. A Claude-shaped fixture also verifies that discovery loads the Claude diagram alias and keeps the canonical tool hidden.

| Workload and measure | Direct | Deferred |
| --- | ---: | ---: |
| Initial declaration bytes | 39,238 | 37,296 |
| Routine file read requests | 2 | 2 |
| Routine file read request bytes | 87,619 | 83,691 |
| Diagram requests | 2 | 3 |
| Diagram request bytes | 89,053 | 133,492 |

The wire tool list changed when discovery loaded the diagram. The script also verifies that native resume retains the loaded diagram, planning keeps direct access, explicit exclusions remove the candidate, and Code Mode's `searchTools()` cannot discover the model-only diagram. The fixture measures JSON bytes and requests with scripted responses. Provider token usage, billing, cache reuse, and discovery quality require live measurements.

## Live Codex comparison

Run `bun --no-env-file acceptance/tool-search-live.ts` from Indie with an existing Pi Codex sign-in to repeat the comparison on `openai-codex/gpt-5.6-luna`. The benchmark uses fresh in-memory sessions, synthetic inputs, read-only tools and at most four requests per case. Both arms use the same model and reasoning setting with Pi cache warming disabled. The live SDK check verifies the requested read result and the diagram tool receipt. The terminal loopback fixture verifies rendering.

| Workload | Exposure | Requests | Uncached input | Cache reads | Cache writes | Output | Wall time | Call sequence |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Read | Direct | 2 | 1,548 | 1,491 | 0 | 34 | 1.85 s | Passed |
| Read | Deferred | 2 | 1,162 | 1,105 | 0 | 34 | 2.17 s | Passed |
| Diagram | Direct | 2 | 1,721 | 1,516 | 0 | 174 | 4.93 s | Passed |
| Diagram | Deferred | 3 | 1,446 | 3,278 | 0 | 177 | 5.15 s | Passed |

Pi reports uncached input and cached tokens separately. Total input fell from 3,039 to 2,267 tokens for the read, and rose from 3,237 to 4,724 tokens for the diagram. A repeat on the final alias again passed both reads and the direct diagram. The deferred diagram found the intended tool, repeated its call, and exhausted the four-request budget at 6,818 input tokens. The live SDK has no diagram viewer, while the loopback terminal case verifies the rendered result.

A longer matched comparison on the same route crossed over between four and five reads before discovery. Repeated pairs lost 503–584 total input tokens after four reads and saved 515–587 after five. Deferral saved 6,208 input tokens across eight reads when the diagram was never needed. It defaults on for this benchmarked route. Set `lead.tools.tool_search_routes = []` for direct declaration.
