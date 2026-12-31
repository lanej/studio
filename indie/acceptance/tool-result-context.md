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

This extends the original benchmark without changing its workload or historical measurements. Each of the three strategies starts with a fresh, identical synthetic log and session for each case, uses the same prompt and accepted answer, and has Code Mode available. Full Bash disables shell compaction; compact Bash and Code Mode enable it. Both Pi compaction and idle trim are disabled, as is cache warming. The fixture uses one scripted loopback provider, with no live credentials or usage accounting. It captures UTF-8 byte lengths of complete serialized request bodies, peak and cumulative, tool result bytes introduced and replayed, tool argument bytes, tool calls, scripted Bash invocations (including nested ones), and evidence recovery calls. Each historical case resumes its own persistent session after the source is replaced. CI runs the native benchmark in a dedicated Studio checks step on both supported Bun configurations and retains the resulting JSON as a workflow artifact.

| Case | Acceptance contract |
| --- | --- |
| Boundary | Exact opening and closing receipt lines from the unchanged 25,664-byte shard. Only these two known boundaries are requested; there is no claim about unseen content. |
| Interior | All three exact `RETRY_FAILED` lines in order, with count 3; two are beyond the 1,024-byte head and 4,096-byte tail, one is visible in the tail, and a similar recovered-event line is excluded. The preview-only extraction is explicitly rejected (one finding rather than three). |
| Historical | Same boundary answer, then, after source replacement and session resume, exact original bytes reconstructed from model-visible historical text or paged evidence; accepted answer contains original byte length and SHA-256. |

For the interior case compact Bash follows the retained-output reference and all continuation cursors to prove completeness; Code Mode reads the full underlying log and returns only the extracted facts and observed input length. For historical recall Code Mode explicitly saves a local copy during its first call (`cp -- staging.log retained.log && cat retained.log`) and returns each 16,000-character evidence page with a later Code Mode call, using the same surrogate-safe page size as shell recovery. The native fixture verifies the original Bash result is in the saved session or the Code Mode copy is byte-identical before editing the source. Every recovered page is concatenated and compared exactly against the original, not merely checked for a matching phrase. The copy is fixture-local, not a Studio-managed receipt: production use would require snapshot lifetime, integrity, access control, and cleanup guarantees. Without the copy (or another retained authority) Code Mode extraction alone cannot recover arbitrary omitted historical bytes. Its historical arm writes an extra 25,664-byte copy and reads the complete copy in each page call; the direct arms read the log once and replay the saved result. The accepted answers are derived from exposed result messages and compared against an independent expected answer; they do not come from the expected answer directly.

### Portable replay (not native Pi measurements)

Run `node acceptance/tool-result-extraction-replay.ts` with Node 24 or `bun acceptance/tool-result-extraction-replay.ts`. This is useful when the terminal fixture cannot run. It uses the same workload generator, scripted decisions and acceptance checks, executes the actual Bash commands and generated Code Mode JavaScript locally, and models the merged preview and recovery rules and a minimal JSON chat request envelope. It does **not** implement native Pi request construction, tool declarations, transport, rendering, or session persistence. The retained direct Bash result is in replay memory; the Code Mode snapshot is on disk. It reports a different measurement label, so do not compare its absolute byte counts against the original native terminal measurements above.

Observed portable replay (Node 24.24.0, nine runs, all accepted):

| Case | Strategy | Requests | Recovery calls | Cumulative JSON bytes | Peak JSON bytes | Cumulative vs full |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Boundary | Full Bash | 2 | 0 | 26,975 | 26,579 | — |
| Boundary | Compact Bash | 2 | 0 | 6,511 | 6,015 | −75.9% |
| Boundary | Code Mode | 2 | 0 | 1,625 | 1,129 | −94.0% |
| Interior | Full Bash | 2 | 0 | 26,973 | 26,512 | — |
| Interior | Compact Bash | 4 | 2 | 61,564 | 32,395 | +128.2% |
| Interior | Code Mode | 2 | 0 | 1,846 | 1,285 | −93.2% |
| Historical | Full Bash | 3 | 0 | 53,868 | 26,893 | — |
| Historical | Compact Bash | 5 | 2 | 68,387 | 32,776 | +27.0% |
| Historical | Code Mode | 5 | 2 | 50,684 | 29,043 | −5.9% |

Unweighted sum across the three isolated cases: full Bash 107,816 bytes / 7 requests, compact Bash 136,462 bytes / 11 requests, Code Mode 54,155 bytes / 9 requests. These sums are a fixture mix, not an estimate for Studio production traffic. For the interior case the model receives 25,530 bytes of newly introduced full Bash result, 5,246 preview bytes plus 25,558 recovery-result bytes (including the cursor), or 222 bytes of Code Mode result text. Code Mode pays for a larger tool argument (312 vs 50 bytes for full Bash), included in the next request envelope. Historical Code Mode must expose the original, losing most of its advantage, and has an 8.0% higher peak than full Bash in this replay.

The benchmark compares raw Bash output with compaction and scripted extraction, not the best possible shell-side `grep` / `awk` extraction and not Code Mode batching. The scripts know the extraction contract; passing them demonstrates deterministic evidence completeness and transport overhead for these call sequences, not an autonomous model's ability to choose a strategy, program the extraction, notice hidden findings or recover correctly. The replay does not estimate tokenizer counts, cached vs uncached input, cache writes, billing, latency, output/reasoning tokens, or live quality. Both runners deliberately report `providerUsage: null`. A live experiment must use the same model, reasoning level, task rubric, and fresh sessions, repeat the cases, and collect provider-reported input, cache-read/write and output usage and acceptance rates rather than treating bytes as tokens. Native terminal verification remains pending where the supported Bun and installed Pi dependencies are unavailable.
