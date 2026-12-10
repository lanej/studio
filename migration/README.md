# Studio collection cutover

Run the rehearsal from the collection root with Bun, Git, and an authenticated GitHub CLI.

```sh
bun install --cwd migration --frozen-lockfile
bun migration/cutover.ts plan --workspace /path/to/new/rehearsal --candidate .
bun migration/cutover.ts verify --workspace /path/to/new/rehearsal
```

The rehearsal writes a bare Git repository, a manifest with exact source and PR heads and issue evidence, and a historical issue and PR index. It fetches original PR tips and builds candidate commits from their patches. With `--candidate`, replays target the reviewed collection tree and flag relocated workflow paths for reconciliation. Without it, replays target the pristine import for preliminary checks. Review the integrated replays before publication. The [historical index](history.md) links closed issues, PR discussions, and release pages at their original URLs.

A live transfer requires a JSON approval file containing `manifestDigest`, `collectionCommit`, `dotfilesCommit`, and `pullRequests`. Each pull request record contains the original GitHub URL in `original`, the Studio PR `number`, and its full `head` commit. An incoming continuation must be a draft with the original URL and head in its body. Review the continuation diff on the integrated base, verify collection and dotfiles checks, and check Publisher tracking before making the approval file.

```sh
bun migration/cutover.ts apply --workspace /path/to/new/rehearsal --approval /path/to/approval.json
bun migration/cutover.ts verify --workspace /path/to/new/rehearsal --approval /path/to/approval.json
```

The issue phase reconciles the current GitHub issue location before requesting a transfer. GitHub can assign new issue and comment IDs, qualify bare references with the source repository, and rewrite references to other moved issues. Verification follows the original issue URL and compares the body, comment text, authors, and timestamps against the pre-transfer evidence. Review any issues with parent, child, or dependency relationships before transferring the batch. Keep `transfer-evidence.json` with the manifest and the `issues.json` journal. If interrupted, inspect `apply.lock/owner.json` and confirm the recorded process has exited before removing that lock and resuming with the same approval. A metadata mismatch requires operator reconciliation before continuing. Keep the source repositories and release assets available while checking old URLs and Publisher receipts.
