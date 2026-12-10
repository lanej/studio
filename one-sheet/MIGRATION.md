# Migrate to OneSheet

Install the renamed crate with `cargo install --path . --locked`. Update commands from `change-lens` to `one-sheet`, Rust imports from `change_lens` to `one_sheet`, and development environment variables from `CHANGE_LENS_*` to `ONE_SHEET_*`. The default capture directory is now `one-sheet-analysis`. Scripts can use `--output` to choose a stable path.

Saved schema-3, schema-4, and schema-5 analyses retain their original bytes and evidence IDs. OneSheet still reads source from the existing `pr-flow/repos` Git cache under `XDG_CACHE_HOME` or `~/.cache`. Historical captures, rendered evidence, and executed transcripts retain the names and provenance recorded when they were produced.

Use the canonical `lanej/one-sheet` URL for fresh captures of standalone PRs. GitHub can redirect a historical URL to the renamed repository, and the capture verifies that the returned repository matches the one requested. Existing captures retain their original repository and cache keys.

## Studio collection

Studio imported the source from [the archived standalone repository](https://github.com/lanej/one-sheet) at `1c927a34a7f6dce9cb8d4350f9ff61d2c1911012`. Access to that repository is required for its historical PRs, issues, and examples linked to archived commits. The archive retains a fixture copied from a separate private repository and five acceptance render receipts that contain absolute machine-local paths. The acceptance tests generate fresh receipts for each run.
