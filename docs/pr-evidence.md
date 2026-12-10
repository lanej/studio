# PR evidence with OneSheet

Use OneSheet when a focused source-backed explanation will help someone review a behavior change, a state transition, or a handoff across components. Start with the reviewer’s question and follow the smallest flow that answers it. The calling agent authors the explanation, OneSheet supplies static evidence and renders the diagram, and Publisher handles authorized publication and delivery.

## Availability

Install [OneSheet](../one-sheet/README.md) with `just install-one-sheet`. Invoke `one-sheet` directly or enable `integrations.oneSheet.enabled` in Studio's `config.toml` and substitute `indie one-sheet` or `producer one-sheet` for the command below. `indie doctor` reports the configured executable. Both CLIs expose offline guidance through `skill --topic one-sheet`. When OneSheet is unavailable, use the Git diff, commit-pinned source links, and observed verification to write the explanation.

## From a change to a PR description

1. **Establish the review range.** Read the final diff and run the relevant checks. OneSheet's current analysis interface needs an existing GitHub PR URL. If the PR has yet to be created, draft from the local diff and enrich the description once a PR exists. Match the captured head and base to the PR's current revisions. Recapture in a fresh directory after either revision changes.
2. **Inspect the evidence.** Run `one-sheet analyze "$pr_url" --output "$capture_dir"` to save the analysis. Use `one-sheet map "$capture_dir" --status changed` to discover declarations, and inspect added or removed declarations as relevant. Use `one-sheet focus "$capture_dir" --request "$focus_file"` to investigate a specific path or symbol. Check cited lines with `one-sheet source "$capture_dir" --revision after --path "$source_path" --start-line "$line" --line-count 20` and use `before` for the captured merge base. Read structured results and actionable errors, including ambiguous selectors and unresolved relationships. Verify unsupported languages or unresolved calls directly in the diff or with runtime evidence, and name any uncertainty that remains.
3. **Author and preview.** Use `one-sheet style` for the story format, then run `one-sheet render "$capture_dir" --request "$story_file" --output "$diagram_dir"`. Keep the flow small enough to read at PR width. Open `diagram.svg`, check the pinned citations in `diagram.md`, and simplify the story if the renderer reports a fit error. Describe static evidence and observed runtime behavior distinctly.
4. **Hand off the finished description.** Keep the draft Markdown, `diagram.svg`, and its source links together. Embed a reviewer-accessible image URL before sending the body to Publisher, keeping the source links below the image. Preserve the running-interface screenshot for UI changes. Validate the finished body using `publisher pr validate --title "$title" --body-file "$body_file"`, then follow the appropriate [Publisher workflow](../publisher/docs/pr-submission.md). After an authorized publication or update, verify the saved body and rendered links and images.

For a worked review target, capture [Studio #186](https://github.com/lanej/studio/pull/186) and use this focus request to inspect language selection. The path is relative to the captured revision.

```json
{
  "seeds": [{"path": "code-intelligence/languages/resolve.ts", "symbol": "createLanguageResolver"}],
  "direction": "both",
  "depth": 1
}
```
