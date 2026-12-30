# Morris refinement benchmark

From `indie/`, run `bun acceptance/morris-refinement.ts`. The command drives the native Indie terminal against an isolated loopback provider and emits a JSON report after both runs pass. The minimum-Bun Studio checks job publishes the report as the `morris-refinement` artifact.

`morris-refinement-v1` starts a standalone Morris discovery and runs 23 turns. The scripted operator narrows requirements, challenges alternatives, reverses an early decision after new evidence, and reconciles the work breakdown. The operator validates a direct file edit before the model attempts to use the old revision. The fixture checks that the attempt fails and leaves the validated artifacts intact. It then drives Pi's native `/compact`, resumes the same session, and inspects the final breakdown with `/plan`.

The checks cover exact final Markdown and saved snapshots, decision supersession, rationale and unresolved questions in the effective context, preservation of the transcript before compaction, and absence of approval, handoff, runtime records, or project writes. The scripted summary can only repeat decision evidence present in Pi's compaction requests. This tests continuity across the host boundary with a deterministic summary.

## Baseline

Measured on macOS arm64 with Bun 1.4.5 and Pi 1.8.0 against Studio revision `381569e509add52018f84f9c78d008e91947937f`, before the planning optimizations tracked in [#297](https://github.com/lanej/studio/issues/297). The artifacts use the standalone Morris Markdown authoring path. Native OpenSpec comparisons depend on its authoring integration.

| Measure | Warm TTL | Expired TTL |
| --- | ---: | ---: |
| Operator turns | 23 | 23 |
| HTTP requests, including compaction | 85 | 85 |
| Full planning snapshot reads | 10 | 10 |
| Request body bytes, cumulative | 9,434,215 | 9,434,215 |
| Scripted response payload bytes, cumulative | 11,118 | 11,118 |
| Estimated input tokens | 2,358,554 | 2,358,554 |
| Estimated output tokens | 2,780 | 2,780 |
| Provider-reported cache read/write tokens | Unavailable | Unavailable |
| Peak serialized messages | 116,166 B | 116,166 B |
| Serialized messages on first request after resume | 62,971 B | 62,971 B |
| File write/edit argument bytes, cumulative | 6,827 | 6,827 |
| Largest localized edit arguments | 950 B | 950 B |
| Retained transcript | 214,757 B | 214,757 B |
| Median operator turn time | 103 ms | 104 ms |
| Compaction wall time | 104 ms | 104 ms |

The two runs configure Indie’s cache expiry policy for one hour and one millisecond. The provider simulates neither a cache nor model inference. Request bytes include the complete serialized HTTP body. Response payload counts assistant text or the tool name and serialized arguments, excluding streaming envelopes. Token estimates divide cumulative bytes by four and round up. Use them as coarse workload proxies. The report also records per-request message size, tool schema bytes, fixture processing time, and per-turn terminal wall time. Timing includes fixture and terminal overhead and varies by machine.

The regression limits allow 135,000 bytes at peak for serialized messages and 11,000,000 cumulative request bytes. After the initial draft, the fixture requires targeted edits with at most 1,200 argument bytes per tool call. Use the same scripted operator turns and final artifact expectations for each implementation phase. Compare request count, schema size, context growth, and write arguments separately. Billing and model behavior require representative real-provider measurements.

## Structured draft updates

Run `bun acceptance/morris-refinement.ts --structured` from `indie/` to replay the 23-turn workload using full structured replacements and incremental updates on the same host. The fixture checks the final plan and specification, decision supersession, rejected stale writes after an intervening operator save, continuity after compaction and resume, and the absence of approval or runtime work. Run `--structured-baseline` with the same driver in a checkout of the pre-change host to measure the original full-write tools.

Measured on macOS arm64 with Bun 1.4.5 and Pi 1.8.0. The pre-change host was Studio revision `ebdc3cea171e0ebf6f47339306093f7bd485b74d`. Both configured cache policies produced the same counts and byte totals.

| Measure | Pre-change full writes | Current full writes | Current incremental writes |
| --- | ---: | ---: | ---: |
| Provider requests | 74 | 74 | 74 |
| Write arguments after initial draft | 11,627 B | 11,627 B | 3,886 B |
| Largest write after initial draft | 1,184 B | 1,184 B | 720 B |
| Cumulative request bytes | 12,150,879 | 12,976,124 | 12,762,303 |
| Cumulative tool schema bytes | 2,235,552 | 3,053,225 | 3,053,225 |
| Peak serialized messages | 242,591 B | 242,612 B | 234,765 B |
| Median operator turn time, warm policy | 103.8 ms | 102.7 ms | 103.2 ms |

Incremental updates reduced refinement write arguments by 67%. Cumulative request bytes rose 5% versus the pre-change host as the added tool schemas outweighed the shorter messages. The scripted provider measures request traffic and terminal time. Live model behavior, provider cache usage, and billing remain unmeasured.

## Native OpenSpec

With OpenSpec 2.4.1 on PATH, run `bun acceptance/openspec-refinement.ts` from `indie/`. The fixture runs the same 23 operator turns through native OpenSpec proposal, design, capability spec, and tasks files. The full-read strategy asks the CLI for context and reads all four artifacts before each amendment. The scoped strategy uses the artifact index to read the affected files and their dependencies. Both use the existing file tools for exact-text edits and run strict native validation.

Both strategies verify byte-for-byte final artifacts, preserved decision history after compaction and resume, rejection of a stale edit after an operator changes the task file, and cancellation of native review without granting approval. The scoped run also checks the changed-artifact notice, a fresh baseline after compaction, and the consistency guidance. The fixture scripts the reconciliation response and checks that it reads both the requirement and the affected task.

Measured on macOS arm64 with Bun 1.4.5, Pi 1.8.0, and OpenSpec 2.4.1. The pre-change measurements used the same fixture with `--full-only` in an isolated copy of Studio revision `0fa8da1c77a506791e04876a2581a76710ba283a`. The regular fixture also measures full reads on the new host to isolate the effect of scoping.

| Measure | Pre-change warm | Scoped warm | Pre-change expired | Scoped expired |
| --- | ---: | ---: | ---: | ---: |
| Provider requests | 101 | 69 | 101 | 69 |
| Artifact reads | 38 | 15 | 38 | 15 |
| Cumulative request bytes | 6,521,958 | 3,725,414 | 6,522,006 | 3,725,414 |
| Peak serialized messages | 71,421 B | 46,458 B | 71,422 B | 46,458 B |
| Cumulative file write arguments | 7,161 B | 7,161 B | 7,161 B | 7,161 B |
| Median operator turn time | 104.6 ms | 156.2 ms | 104.2 ms | 156.2 ms |

Scoped refinement reduced request bytes by 43% and artifact reads by 61% against the pre-change host. The new host observes native artifacts before each turn, and the scoped fixture took about 52 ms longer per median turn. The loopback provider measures request traffic and terminal time with scripted responses. It cannot measure live model judgment, provider cache behavior, or billing.

### Revision-aware read projection

Run `bun acceptance/openspec-refinement.ts --verify-trim` to assert that the warm run preserves the prefix and the expired run shortens at least one verified read. This uses the same 23 turns and the same current-artifact and approval assertions. The idle-trim acceptance file also checks exact recovery from a retained branch receipt, preservation of removed rationale, and rejection of a limited or externally superseded read as the replacement.

Measured against Studio revision `001ea236ec3ffdae1cfb6c59604bccfb8f511561` on macOS arm64 with Bun 1.4.5 and OpenSpec 2.4.1. The expired-cache results show a modest gain because scoped reads already avoid most duplicates.

| Native OpenSpec run | Before request bytes | After request bytes | Requests before and after | Peak shortened reads |
| --- | ---: | ---: | ---: | ---: |
| Full reads, expired TTL | 7,774,850 | 7,745,862 | 101 | 8 |
| Scoped reads, expired TTL | 4,482,181 | 4,480,234 | 69 | 1 |
| Scoped reads, warm TTL | 4,482,181 | 4,482,181 | 69 | 0 |

The expired scoped run saved 1,947 cumulative request bytes with the same 15 artifact reads and 7,161 write-argument bytes. Estimated input fell from 1,120,546 to 1,120,059 tokens, with estimated output unchanged at 2,955 tokens. Peak serialized messages stayed within one byte of 46,554. On the same build, the scoped warm median ranged from 105 to 155 ms across repeats even though neither run shortened a read. Terminal polling and native CLI calls contribute to that variation. These samples cannot isolate a latency effect from projection. Provider cache tokens and billing are unmeasured.
