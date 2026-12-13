# README showcase assets

The README uses Josh Lane’s published Studio artwork and terminal captures from [the Studio article](https://lanej.io/writing/studio/). Keep the illustrations in the restrained copper and Midnight palette and preserve the distinction between a conceptual illustration and a native interface capture.

## Workflow illustration

`studio-overview.svg` adapts [`static/study/studio-plate.svg`](https://github.com/lanej/lanej.github.com/blob/c18481700cb630bd07e91ba74feed804e63069ae/static/study/studio-plate.svg), source blob `c1c2102889e734537b906505015ceb0c70aafa7d`. It adds an opaque Midnight canvas, self-contained colors, and an accessible description so the artwork works in either GitHub theme.

`studio-overview-mobile.svg` uses the same graph, schedule, and review motifs in a stacked composition. The README selects it at viewport widths of 600 pixels or less. Both illustrations pair the Studio and Producer labels with their [approved marks](../brand/README.md). The illustrations describe responsibilities; they are not screenshots of the application.

Edit these SVGs directly. They require no external fonts, scripts, linked resources, or image-generation pipeline.

## Native terminal captures

These four files are unchanged copies from [`content/writing/studio/` at website commit c184817](https://github.com/lanej/lanej.github.com/tree/c18481700cb630bd07e91ba74feed804e63069ae/content/writing/studio):

| File | Source Git blob |
| --- | --- |
| `studio-specification.png` | `bc7e3e046cd046b6363f1a5aeb5db89f13141172` |
| `studio-specification-mobile.webp` | `cc44feca4369c1d4bdfcc4f74e4fd29df045da7d` |
| `studio-plan.png` | `2545cc4b61d6910b226997725f2dc3bd2831fdee` |
| `studio-plan-mobile.webp` | `464b6e6dfb93f92353f1988f5512dca344416b43` |

The specification image comes from a native Studio terminal capture. The plan image shows a representative event-export fixture, not a live customer or private project. Both use Sage Midnight. The mobile images focus on the relevant interface area; the README links to each full capture for context.

When refreshing the showcase, capture the running interface and keep the matching desktop and phone views together. Do not redraw interface text or controls. The other images in this directory retain the provenance described by their associated guides and acceptance scripts.

## Guide captures

The `documents-sage-*` views come from `bun run test:documents-native --output DIRECTORY`. The fixture exercises Indie and Neovim in an isolated Zellij session with a local deterministic provider. The PNGs reconstruct captured terminal cells using the Sage Midnight fixture profile. The floating, response, and narrow views correspond to the fixture’s `normal`, `response`, and `narrow` captures.

The wide and narrow `sage-search-output-*.png` files come from [the native search review captures](../../.github/review/search-output/), where the matching audit data records the capture palette.
