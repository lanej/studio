# Studio identity

Studio’s **Cut** mark carries the aperture from the terminal into the repository and website. Six solid blades surround an open hexagon. The mark uses original geometric paths, with a circular exterior and transparent seams. Its shape and orientation stay consistent across the supplied assets.

![Studio Cut mark, wordmark, color treatments, and small-size examples](studio-brand-sheet.png)

## Assets

| Asset | Use |
| --- | --- |
| [Sage mark](studio-mark.svg) | Website headings and discovery entries on dark surfaces. |
| [Midnight mark](studio-mark-midnight.svg) | A square mark with a background for mixed document themes. |
| [Transparent lockup](studio-lockup.svg) | Mark and outlined Studio wordmark on an existing dark surface. |
| [Midnight lockup](studio-lockup-midnight.svg) | README identity with a fixed background for legibility in either GitHub theme. |
| [Favicon](studio-favicon.svg) | Mark on a rounded Midnight tile for Studio-specific browser surfaces. |

Use the mark alone where space is limited. The website retains its existing title typography beside the mark. The README uses the full lockup above “A workshop for coding agents.” The workflow illustration remains a separate explanation of Studio, Producer, and Publisher.

## Color and size

| Role | Color |
| --- | --- |
| Primary mark | Sage `#ACC8B7` |
| Canvas | Midnight `#0D1513` |
| Wordmark or monochrome mark | Off-white `#EEF1EE` |
| Editorial alternative | Copper `#DDA783` |

These colors come from [Studio’s Sage Midnight theme](../../resources/sage-midnight.json). Keep the primary mark sage on a dark surface. Use the opaque variants when the surrounding document theme is unknown. The same geometry was inspected at 16, 20, 24, 32, and 48 pixels; the central opening stays visible at 16 pixels and blade separation is clearer from 20 pixels upward.

## Construction and typography

The canonical mark is [studio-mark.svg](studio-mark.svg): six identical curved triangular paths rotated in 60-degree increments on a 256-unit canvas. The outer radius is 112 units, with 8-unit seams. All variants retain those paths. The terminal’s corresponding single-cell symbol remains Nerd Fonts `nf-md-camera_iris`, `U+F0104`.

The outlined wordmark uses Noto Sans Display Bold by Google under the [SIL Open Font License 1.1](OFL-Noto.txt). Its glyph shapes are unmodified. The assets contain vector paths and fixed colors, with no live text, embedded font, raster image, script, or external resource. They introduce no website font dependency.
