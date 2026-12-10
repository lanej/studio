# OneSheet

Keep the Rust CLI independently installable and preserve its structured stdout, stderr, exit status, and versioned saved analyses. Source and evidence IDs already cited in a PR must keep their meaning. Confirm that old captures still open when changing their reader. Keep static evidence, agent-authored explanations, and runtime observations distinct.

Run `cargo fmt --check`, `cargo test --locked`, and `cargo clippy --locked --all-targets -- -D warnings` from this directory. When changing the CLI contract, exercise the caller path in [Indie and Producer](../docs/pr-evidence.md).
