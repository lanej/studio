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
