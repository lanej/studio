# Parcel coordination workspace

This opt-in prototype accompanies [Studio #355](https://github.com/lanej/studio/issues/355). It adds one tool to a single Indie lead session. The model selects total or per-prospect contribution. Takumi renders a local HTML and CSS template to PNG inside Bun. Only the selected metric crosses the tool boundary. No model-supplied HTML, external images or scripts are accepted.

## Try it

Use an installed Indie with a configured model. Run `bun install --frozen-lockfile --ignore-scripts` in this directory once, then run `./start` to open the conversation with the first question. The prompt goes to the configured model. Ask “What does that look like per prospect? Update the same view.” Use `/parcel` to hide or restore the dashboard. A hidden dashboard stays hidden during updates.

Use a graphics-capable terminal with at least 108 columns and 22 rows. The example was tested with Kitty graphics at 136 × 36. Smaller and text-only displays get a compact summary. Use a dedicated lead session because the prototype shares the right column with Morris. Its view is transient and clears on tree navigation or shutdown.

## Reading the example

The illustrative 36-month routing contributions are before fixed launch costs. The lower-volume cohort has 900 prospects at 400 monthly labels each and a modeled loss of $8,864. The higher-volume cohort has 100 prospects at 4,000 monthly labels each and a modeled gain of $2,472. The follow-up divides each total by its prospect count. These inputs are fixed examples, not a live connection to a study or an estimate of realized demand.

## Reproduce offline

Install the pinned dependencies in the repository's `indie` directory for the native terminal fixture. From this directory, run `bun demo.ts /tmp/indie-parcel-demo`. The fixture supplies deterministic model replies and runs both turns through the real Indie TUI. It checks the PNG transmitted for each turn, the retained editor draft, dismissal, restoration and narrow layout. The terminal text and graphics protocol stream are saved separately from the dashboard PNGs. Run `../../indie/node_modules/.bin/tsc -p .` to check the example.
