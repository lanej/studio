# Edit diff readability

These images show the production edit renderer running in a native Pi terminal with Studio's installed Sage Midnight theme. The fixture executes the real edit tool against isolated source files, retains its result, and replays that result without external inference.

| Capture | State |
| --- | --- |
| [Before](before.png) | The reported structural Python edit at 210 columns using main commit `35016e83c6d33c3cf034b80f4fa801e49e04e804`. |
| [After](after.png) | The same edit and width, with full-width statements and distinct change backgrounds. |
| [Narrow](narrow.png) | The same edit at 90 columns, including continuation gutters. |
| [Split](split.png) | Short statements at 120 columns, with Before and After labels. |

The observed-cell assertions cover source numbering, wrapping, semantic change-marker colors, retained string syntax highlighting, distinct addition/removal backgrounds, and restoration of the tool surface before the split divider. The manifest records the theme and fixture hashes and the selected image hashes.

Run `bun run test:diff-native -- --output .aot/diff-readability` to exercise the full Studio lead. These local captures used `--renderer-only` because this execution host rejects Studio's activation Unix socket. That explicit mode runs the production code-intelligence extension inside native Pi; it does not prove full Studio activation. CI runs the full lead by default.
