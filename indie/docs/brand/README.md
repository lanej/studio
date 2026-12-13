# Studio identities

**[Indie](indie.md)** has its own glyph-first identity: `✦` (U+2726). The director's chair is its secondary illustration. Studio's Full Spectrum aperture remains the collection identity.

**[Morris](morris.md)** uses `◉` (U+25C9) for discovery in Indie. Its [Interrotron mark](morris-mark.svg) centers an eye inside a camera lens.

## Studio identity

**Full Spectrum** is the default color treatment for Studio’s **Cut** aperture. Six colored blades surround an open hexagon in the README, website, and Studio favicon. Interactive `studio` and `indie lead` sessions display the transparent aperture and outlined wordmark when Pi can show inline images. With terminal graphics unavailable or images disabled, Studio draws the six blades in colored text cells. Both versions fit shorter panes. The smallest panes show the Studio name. At 72 columns by 24 rows or larger, Studio places the configured companion marks in a grid to the right of the aperture and wordmark. One or two companions occupy a single column. Three or four fill two columns. Text terminals use the same arrangement with companion names. Producer follows `runtime.enabled`, Publisher follows `integrations.publisher.enabled`, Stagehand follows `integrations.worktrees.enabled`, and Copydesk requires both the Neovim and Zellij integrations. Set `startup = "studio-only"` under `[display]` to keep the aperture alone at any size. The one-cell status-line glyph uses the theme accent.

![Studio’s Full Spectrum aperture, wordmark, palette, and small-size examples](studio-brand-sheet.png)

## Assets

| Asset | Use |
| --- | --- |
| [Full Spectrum mark](studio-mark.svg) | Website headings and discovery entries on dark surfaces. |
| [Midnight mark](studio-mark-midnight.svg) | A square mark with a background for mixed document themes. |
| [Transparent lockup](studio-lockup.svg) | Mark and outlined Studio wordmark on an existing dark surface. |
| [Midnight lockup](studio-lockup-midnight.svg) | README identity with a fixed background for legibility in either GitHub theme. |
| [Favicon](studio-favicon.svg) | Mark on a rounded Midnight tile for Studio-specific browser surfaces. |

Use the mark alone where space is limited. The website retains its existing title typography beside the mark. The README uses the full lockup above “A workshop for coding agents.” The workflow illustration remains a separate explanation of Studio, Producer, and Publisher.

Run `bun scripts/render-studio-startup.mjs` after editing the transparent lockup to regenerate the 1200 × 384 PNG used by terminal graphics protocols.

## Color and size

Read the blades clockwise from the left edge. The flat fills come from [Studio’s Sage Midnight theme](../../resources/sage-midnight.json).

| Blade position | Color |
| --- | --- |
| Left | Sage `#ACC8B7` |
| Upper left | Aqua `#8CC5CC` |
| Upper right | Lavender `#C4B2D9` |
| Right | Rose `#D89DAE` |
| Lower right | Copper `#DDA783` |
| Lower left | Amber `#E8C88B` |

The canvas is Midnight `#0D1513` and the wordmark is off-white `#EEF1EE`. Use the opaque variants when the surrounding document theme is unknown. The same geometry was inspected at 16, 20, 24, 32, and 48 pixels; the central opening stays visible at 16 pixels and blade separation is clearer from 20 pixels upward.

## Construction and typography

The canonical mark is [studio-mark.svg](studio-mark.svg): six identical curved triangular paths rotated in 60-degree increments on a 256-unit canvas. The outer radius is 112 units, with 8-unit seams. All variants retain those paths. The terminal’s corresponding single-cell symbol remains Nerd Fonts `nf-md-camera_iris`, `U+F0104`.

The outlined wordmark uses Noto Sans Display Bold by Google under the [SIL Open Font License 1.1](OFL-Noto.txt). Its glyph shapes are unmodified. The assets contain vector paths and fixed colors, with no live text, embedded font, raster image, script, or external resource. They introduce no website font dependency.

## Producer

Producer is [Studio’s execution runtime](../../RUNTIME.md). Its [open clapperboard](producer-mark.svg) uses the outline of `nf-md-movie_open` (`U+F0FCE`) from Hack Nerd Font Mono v3.4.0. The slate is Sage Midnight blue (`#95B5D3`). From hinge to tip, the raised arm alternates blue, off-white (`#EEF1EE`), blue, and off-white. The terminal uses the same silhouette in a single blue cell. The [Midnight lockup](producer-lockup-midnight.svg) pairs the mark with the Noto Sans Display Bold wordmark on an opaque background for GitHub.

![Producer brand sheet with the blue clapperboard, off-white stripes, terminal glyph, and display sizes](producer-brand-sheet.png)
