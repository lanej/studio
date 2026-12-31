# Tool-result context benchmark

From `indie/`, run `bun acceptance/tool-result-context.ts`. Both cases launch a daily Indie terminal against the same scripted loopback provider. One overrides `lead.tools.compact_shell_results` to false and the other uses the default. The script checks staging shard logs, reads acceptance criteria, checks structured Bash output through Code Mode, and encounters a failed shell command. It replaces the first source log, resumes the saved session, and requires the original text exactly. A separate probe checks that Pi's native truncation notice survives unchanged.

The baseline provider saw 308,012 replayed bytes from Bash, 40,092 from file reads, and 369 from Code Mode. This fixture exercises local tools only. It does not measure web fetch.

| Metric | Full results | Compact shell results |
| --- | ---: | ---: |
| Cumulative request bytes | 828,839 | 777,144 |
| Peak request bytes | 157,471 | 122,337 |
| Bash result bytes introduced | 102,700 | 41,431 |
| Bash result bytes replayed | 308,012 | 166,221 |
| Requests, including recovery | 8 | 10 |
| Recovery requests | 0 | 2 |

The compact run saved 6.2% of cumulative request bytes and 22.3% of peak request bytes, including both recovery requests. Only model-facing result text changes. The failed shell result, nested Code Mode result, saved original and accepted outcome stay intact. These are serialized request measurements from a fixture with no live model or provider cache.

## Matched extraction benchmark

Run from `indie/` after installing the locked dependencies with the supported Bun runtime:

```sh
bun acceptance/tool-result-extraction.ts
```

The original fixture and its historical measurements above are unchanged. The matched runner now exercises five strategies on four accepted tasks. Each case has a fresh identical log, session, scripted provider and acceptance contract. Full Bash disables shell compaction; all other strategies enable it. Pi compaction, idle trim and cache warming are disabled. Measurements include complete serialized request bodies (UTF-8 cumulative and peak bytes), new and replayed tool-result bytes, tool argument bytes, request and tool-call counts, nested Bash invocations, retained-output queries and explicit evidence recovery. Historical cases replace the source file and resume the persisted session before the follow-up. CI retains separate native JSON artifacts for both supported Bun configurations.

| Case | Acceptance contract |
| --- | --- |
| Boundary | Exact opening and closing receipt lines from the unchanged 25,664-byte shard. No assertion about unseen content. |
| Interior | All three exact `RETRY_FAILED` lines in order and count 3; two lie outside both preview boundaries and the recovered-event decoy is excluded. Preview-only extraction is rejected. |
| Historical | Same boundary answer, then after replacing the source and resuming, reconstruct the original text from model-visible evidence and report byte length and SHA-256. |
| Historical query | Boundary answer from the interior fixture, then after replacing the source and resuming, retrieve all three exact original failure lines and count without exposing every original byte. |

| Strategy | Initial operation | Historical authority |
| --- | --- | --- |
| Full Bash | Unfiltered direct Bash, compaction off | Original model-visible result |
| Compact Bash | Unfiltered direct Bash, compact preview | Explicit verified recovery pages |
| Code Mode | Complete nested Bash result; emit only relevant facts | Explicit local fixture snapshot, read by Code Mode |
| Filtered Bash | Source-side `head`/`tail` or anchored `grep` | Explicit local fixture snapshot, filter or read exact pages |
| Retained query | Unfiltered direct Bash, compact preview; query the receipt in Code Mode if needed | Same verified active-branch shell receipt, no snapshot or re-execution |

The reader is Code Mode-only: `const { output } = await tools.studio_read_retained_output({entryId});`. The complete verified text is available inside the program; only selected script output reaches the model. The reader uses the same receipt and SHA-256 verification as explicit recovery, rejects absent, edited or unverifiable entries, and is gated on a persistent daily lead with compaction and Code Mode available. The reader is registered only after a retained shell receipt exists on a session branch; unrelated sessions incur no additional tool declaration. A separate native invalid-ID probe runs outside the measured cases. The exact-history contract deliberately exposes all original bytes, so even the retained-query arm pages its result. For filtered Bash, the fixed fixture uses two line-boundary pages below the compaction threshold; for Code Mode and retained queries, use the same surrogate-safe page size as normal shell recovery. Both snapshot arms explicitly copy the original and verify it before replacement. The snapshot is fixture-local, not a Studio-managed retention guarantee. The compact and retained-query arms read the source once and recover the exact original from the saved session. All accepted answers are constructed from model-visible messages and checked against the independent oracle. Targeted query results must be small and complete; the native runner also checks that the reader is never a direct model declaration and adds no declaration before the first receipt or in non-retaining strategies.

### Portable replay (not native Pi measurements)

Run `node acceptance/tool-result-extraction-replay.ts` with Node 24 or `bun acceptance/tool-result-extraction-replay.ts`. The replay executes actual Bash commands and generated JavaScript, models preview, retained-result and paging semantics in memory, and uses a minimal synthetic JSON request envelope. It does not implement native Pi serialization, tool declarations, transport, session persistence, or receipt authorization. The original three-strategy replay used the earlier preview without query guidance; do not attribute the small additional preview overhead to provider behavior.

Observed portable replay (Node 24.24.0, all 20 cases accepted):

| Case | Strategy | Requests | Explicit recovery calls | Retained queries | Cumulative JSON bytes | Peak JSON bytes | Cumulative vs full |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Boundary | Full Bash | 2 | 0 | 0 | 26,975 | 26,579 | — |
| Boundary | Compact Bash | 2 | 0 | 0 | 6,639 | 6,143 | -75.4% |
| Boundary | Code Mode | 2 | 0 | 0 | 1,625 | 1,129 | -94.0% |
| Boundary | Filtered Bash | 2 | 0 | 0 | 1,276 | 780 | -95.3% |
| Boundary | Retained query | 2 | 0 | 0 | 6,639 | 6,143 | -75.4% |
| Interior | Full Bash | 2 | 0 | 0 | 26,973 | 26,512 | — |
| Interior | Compact Bash | 4 | 2 | 0 | 61,948 | 32,523 | +129.7% |
| Interior | Code Mode | 2 | 0 | 0 | 1,846 | 1,285 | -93.2% |
| Interior | Filtered Bash | 2 | 0 | 0 | 1,514 | 953 | -94.4% |
| Interior | Retained query | 3 | 0 | 1 | 13,691 | 6,922 | -49.2% |
| Historical | Full Bash | 3 | 0 | 0 | 53,868 | 26,893 | — |
| Historical | Compact Bash | 5 | 2 | 0 | 68,899 | 32,904 | +27.9% |
| Historical | Code Mode | 5 | 2 | 0 | 50,684 | 29,043 | -5.9% |
| Historical | Filtered Bash | 5 | 2 | 0 | 43,754 | 27,545 | -18.8% |
| Historical | Retained query | 5 | 2 | 2 | 70,579 | 34,008 | +31.0% |
| Historical query | Full Bash | 3 | 0 | 0 | 53,597 | 26,754 | — |
| Historical query | Compact Bash | 5 | 2 | 0 | 68,752 | 32,765 | +28.3% |
| Historical query | Code Mode | 4 | 0 | 0 | 5,323 | 2,192 | -90.1% |
| Historical query | Filtered Bash | 4 | 0 | 0 | 3,959 | 1,528 | -92.6% |
| Historical query | Retained query | 4 | 0 | 1 | 20,253 | 7,164 | -62.2% |


The relevant trade-off is incremental knowledge, not merely which tool is smaller. Filtering at the source wins these simple known predicates. For omitted interior evidence, a retained query takes one extra request versus source-side extraction but needs only one Bash invocation, unlike rerunning the command. After replacement it retrieves the original facts without a snapshot file or exposing recovery pages; when the task demands every original byte, it cannot avoid that evidence cost. Code Mode is not a substitute for explicit evidence recovery. The model should choose the cheapest sufficient operation, not unconditionally prefer a particular tool.

The scripted decisions know the extraction contract, so deterministic acceptance tests correctness for the chosen call sequence, not autonomous model tool selection or programming accuracy. Native loopback requests and portable envelopes are different measurements; both deliberately report `providerUsage: null`. Neither measures tokenizer counts, cache reads/writes, actual billing, latency, reasoning/output tokens, or live model quality. A live study must hold model and reasoning level fixed, repeat fresh cases and capture provider-reported usage and accepted outcomes. Native verification of the expanded matrix is required before landing.
