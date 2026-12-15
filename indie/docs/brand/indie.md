# Indie identity

**Canonical glyph: `✦` (U+2726, BLACK FOUR POINTED STAR).** The star is Indie's identity; the director's chair is a secondary illustration. Both use Sage Midnight. Indie is the creative lead, usable independently from Producer, Publisher, Copydesk, and Stagehand.

![Indie brand sheet showing the four-pointed star, chair illustration, typography, Sage Midnight swatches, terminal usage, and size specimens](indie-brand-sheet.svg)

[Editable brand sheet (SVG)](indie-brand-sheet.svg)

## Brand assets

| Asset | Usage |
| --- | --- |
| [Four-pointed star](indie-mark.svg) | Primary vector mark on dark backgrounds, derived from the literal Unicode glyph. |
| [Midnight lockup](indie-lockup-midnight.svg) | Repository README and other places where the surrounding theme is unknown. |
| [App tile](indie-favicon.svg) | Small browser and launcher identity. |
| [Director's chair](indie-directors-chair.svg) | Hero, release, and documentation illustrations only. Not a second glyph. |
| [Brand sheet](indie-brand-sheet.svg) | Source artwork for identity review and future production exports. |

## Unicode comes first

Use the literal character `✦` in terminal labels, status indicators, CLI output and text-only contexts. It is **one Unicode code point**, not a Nerd Font Private Use Area character. The source file should contain the character directly in UTF-8; UTF-16 renders the same U+2726 code point. Check actual terminal cell width and font fallback rather than substituting a look-alike from another font. If the glyph is unavailable, show `Indie` instead of a tofu box.

The vector star is a geometric rendition of U+2726, not a separate symbolic language. Preserve four tapered points, central symmetry, and the simple silhouette. No outlines, sparkle clusters, or overlapping aperture blades.

## Colors and typography

| Token | Color | Role |
| --- | --- | --- |
| Lavender | `#C4B2D9` | Star, chair fabric, identity accents |
| Off-white | `#EEF1EE` | Wordmark and chair frame |
| Midnight | `#0D1513` | Opaque backgrounds |
| Surface | `#17231E` | UI panels |
| Muted | `#A3B1A7` | Supporting copy |

These values are from [Sage Midnight](../../resources/sage-midnight.json); Indie does not introduce a second theme. The illustrated wordmark uses a serif treatment to match the approved sheet; interface text and terminal output retain the existing UI/monospace typography. SVG wordmarks use system font fallbacks and should be converted to paths before font-independent distribution.

## Hierarchy and constraints

1. **Primary:** `✦` alone, including single-cell terminal use.
2. **Secondary:** `✦ Indie` lockup for headings, README, app identity.
3. **Tertiary:** director's chair with `✦` on the backrest for editorial contexts.

At 16–20 px prefer the star alone; the chair needs larger rendering. The chair must not become a terminal glyph, replace the star in controls, or imply that Indie requires Producer. Indie's lead status line uses the star. The Studio aperture identifies the collection and still appears in the startup art.

## Morris

The Morris glyph is `¶` (U+00B6, PILCROW SIGN). It marks the discovery workspace, where operators draft and revise specifications. Use the literal `¶ Morris` in the lead status line and in full-screen reviews. The breakdown drawer footer shows the F6 hint.
