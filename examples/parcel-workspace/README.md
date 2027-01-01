# Parcel coordination workspace

This sample data extension uses Indie’s built-in visual workspace and accompanies [Studio #355](https://github.com/lanej/studio/issues/355). You and Indie share a set of tabs, each with a live conversation and one or two charts. The charts show total or per-prospect contribution. Takumi renders a local HTML and CSS template to PNG inside Bun. The model receives a snapshot on each turn. It uses `parcel_dashboard` to show a metric and `workspace` to inspect or change the arrangement. A revision check rejects stale changes until the model inspects the workspace again. No model-supplied HTML, external images or scripts are accepted.

## Try it

Use an installed Indie with a configured model. Run `bun install --frozen-lockfile --ignore-scripts` in this directory once, then run `./start` to open the conversation with the first question. The prompt goes to the configured model. To replace the current view, ask “What does that look like per prospect?” Use `/parcel` to hide or restore the dashboard. A hidden dashboard stays hidden during updates.

Use Indie in fullscreen mode in a graphics-capable terminal with at least 108 columns and 22 rows. The example was tested with Kitty graphics at 136 × 36. Smaller and text-only displays get a compact summary. Use a dedicated lead session. Indie wraps the existing Pi fullscreen layout and leaves other sessions unchanged. It reads Pi’s internal layoutRoot because the public interface only supplies a setter. If the root is unavailable, it uses a compact summary. Its view is transient and clears on tree navigation or shutdown.

## Share the controls

1. Start with totals. Submit `/workspace`, type `tc` to copy the current selection into a new tab, then `,bi` to switch to per-prospect contribution. Press `i` to type again.
2. Ask “What did I select? Keep this view and add the other measure. Put totals on the left and per prospect on the right above our conversation. Give charts 75 percent of the screen.” The chevron marks the selected chart.
3. From the editor, use `Ctrl-k` to focus the chart above. Use `Ctrl-f` then uppercase `H` or `L` to trade places with the neighboring chart. Focus follows the moved pane. Press `Ctrl-j` to resume typing below. Each tab remembers its arrangement.

Use `Ctrl-h/j/k/l` to move through visible Indie panes. In a new Zellij session with the updated dotfiles navigation plugin, the same key continues to the neighboring terminal at an edge. With the dashboard hidden or in compact mode, movement goes straight to Zellij. Returning to Indie preserves the draft and last pane. Fullscreen stays inside the current Zellij pane. Automatic handoff requires a single attached client. Indie checks ownership twice before requesting focus. A user switching panes between the final check and the request can still redirect the move.

The launcher opts in with `indie lead -- --indie-pane-navigation` followed by the extension arguments. Install the pinned dependencies in the repository’s `indie` directory as well as this directory for the native socket client. In Zellij, `Ctrl-f` plus a direction still targets the outer session. Use `Ctrl-f f` then uppercase `H/J/K/L` to forward a swap to Indie, or use an uppercase direction while navigating a chart. Outside Zellij, use `Ctrl-f` followed directly by the uppercase direction.

| In workspace mode | Action |
| --- | --- |
| `,bb` then `1` or `2` | Pick totals or per prospect |
| `,bo` / `,bi` | Previous or next buffer |
| `tc` / `tx` | Create or close a tab |
| `tn` / `tp` / `t1`–`t6` | Next, previous or numbered tab |
| `H` / `J` / `K` / `L` | Swap the focused pane left, down, up or right |
| `+` / `-` | Adjust the chart group by five percentage points |
| `Ctrl-w x` | Exchange with the next window, or the previous one at the end |
| `s` / `q` | Split the chart area or close the selected chart |
| `h` / `j` / `k` / `l` | Focus left, down, up or right, including the conversation |
| `z` | Toggle single-chart view while keeping chat visible |
| `i` or Escape | Return to the conversation |

The outer split reserves 30–75% for the chart group, subject to editor minimums. A nested split divides that group equally. Exchanging windows preserves the split sizes. Zoom temporarily restores the conversation to its outer position.

For a single action, submit a sequence directly, such as `/workspace tc`. Tab numbers are positions. The model receives both positions and stable IDs. Only the user can enter keyboard navigation or hide the workspace. Closing a pane leaves both buffers in the picker.

## Reading the example

The illustrative 36-month routing contributions are before fixed launch costs. The lower-volume cohort has 900 prospects at 400 monthly labels each and a modeled loss of $8,864. The higher-volume cohort has 100 prospects at 4,000 monthly labels each and a modeled gain of $2,472. The follow-up divides each total by its prospect count. These inputs are fixed examples, not a live connection to a study or an estimate of realized demand.

## Verify the Zellij handoff

On the configured dotfiles workstation, run `uv run zellij-demo.py` from this directory. The check uses the installed Indie and navigation plugin, an offline editor and a private Zellij session with a temporary home. It tests local focus, fullscreen containment, crossing and returning through a shell pane, draft preservation and hidden-dashboard navigation.

## Reproduce offline

Install the pinned dependencies in the repository's `indie` directory for the native terminal fixture. From this directory, run `bun demo.ts /tmp/indie-parcel-demo`. The fixture supplies deterministic model replies and runs the handoff through the real Indie TUI. It checks the PNG transmitted for each turn, the retained editor draft, dismissal, restoration, keyboard selection, model-created split, zoom, tab switching and narrow layout. The terminal text and graphics protocol stream are saved separately from the dashboard PNGs. Run `../../indie/node_modules/.bin/tsc -p .` to check the example.
