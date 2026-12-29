# Prune preview benchmark

Run `python3 scripts/benchmark-prune.py BEFORE_BINARY AFTER_BINARY --runs 3` against two Go binaries built from the baseline and candidate. The fixture makes a real repository with 22 linked checkouts: 17 protected tasks, one dirty checkout, one hidden-index checkout, one native lock, and two clean merged candidates. Archive cleanup is disabled and disk sizes are warmed. The script compares all JSON action/reason pairs before interleaving three measured noninteractive dry runs. It never applies removal to the fixture.

Measured on Linux x86-64 with Go 1.26.12, Git 2.56.1:

| Build | Run 1 | Run 2 | Run 3 | Median |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 5.077 s | 5.005 s | 5.399 s | 5.077 s |
| Candidate | 0.559 s | 0.435 s | 0.454 s | 0.454 s |

Median speedup: **11.2×**. All 22 decisions matched, including both eligible checkouts. The fixture is intentionally small; it exercises repeated task ownership inspection, not the particular Looker repository or macOS disk and process scanning. Native shell eligibility and removal checks remain sequential; independent Git preview metadata checks use up to eight workers, divided across repositories.

## Interactive preview

The following frame was captured from a real 120-column PTY dry run with synthetic session metadata, then rendered from its terminal buffer. It shows resolved ownership and pending rows, with independent HEAD and last-activity ages.

![Live prune table with pending and stale protected worktrees](screenshots/prune-live.png)
