# Producer identity

Producer uses an open clapperboard. The slate and hinge are Sage Midnight blue. From the hinge to the tip, the raised arm alternates blue, off-white, blue, and off-white.

![Producer clapperboard and wordmark, Sage Midnight palette, small-size marks, and terminal glyph](producer-brand-sheet.png)

[Editable brand sheet (SVG)](producer-brand-sheet.svg) · [Brand sheet (PNG)](producer-brand-sheet.png)

| Surface | Asset | Use |
| --- | --- | --- |
| Repository README | [Midnight lockup](producer-lockup-midnight.svg) | The mark and outlined wordmark share an opaque Midnight background so they stay legible in either GitHub theme. |
| Website and diagrams | [Transparent mark](producer-mark.svg) | Place the clapperboard on a dark surface. Use the surrounding site's typography for an adjacent heading. The sheet shows the mark at 16, 20, 24, 32, and 48 pixels. |
| Terminal dashboard | `nf-md-movie_open` (`U+F0FCE`) | The dashboard draws one blue cell beside **Producer**. Use a Nerd Font to display the glyph. |

| Color | Hex | Role |
| --- | --- | --- |
| Blue | `#95B5D3` | Slate, hinge, alternating arm sections, and terminal glyph |
| Off-white | `#EEF1EE` | Two arm stripes and the wordmark |
| Midnight | `#0D1513` | Lockup background |

To refresh the PNG after editing the sheet, run this command from the repository root with Inkscape, Noto Sans Display, and Noto Sans Mono installed.

```sh
inkscape docs/brand/producer-brand-sheet.svg --export-filename=docs/brand/producer-brand-sheet.png
```

## Artwork and attribution

The mark and lockup retain the artwork first published in [Studio PR #136](https://github.com/lanej/studio/pull/136). The clapperboard outline comes from Material Design Icons by Pictogrammers, distributed in Hack Nerd Font Mono v3.4.0. The [mark SVG](producer-mark.svg) includes the glyph source and license notices.

The wordmark uses outlined Noto Sans Display Bold by Google. It renders without a font download. The [SIL Open Font License](OFL-Noto.txt) accompanies the artwork.
