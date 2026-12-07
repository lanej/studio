# Startup artwork

These source SVGs preserve each program’s approved mark, outlined wordmark and embedded attribution. Producer’s original lives in the parent directory.

| Program | Source | Mark |
| --- | --- | --- |
| Producer | [Studio](../producer-lockup-midnight.svg) | Blue open clapperboard with off-white stripes. |
| Publisher | [Publisher lockup](https://github.com/lanej/octo-manager/blob/fd111639412246d071674299ac6fae8cbcf69d68/docs/brand/publisher-lockup-midnight.svg) | Rose hand stamp with an off-white impression. |
| Copydesk | [Copydesk lockup](https://github.com/lanej/copydesk/blob/cf99021c6591ec92fc2dda388d4a9df8e07491c3/docs/brand/copydesk-lockup-midnight.svg) | Copper pen nib with an ink-black collar and a sage-gray edge. |
| Stagehand | [Stagehand lockup](https://github.com/lanej/worktree-manager/blob/b76c4bdd6b0f392a1d6614ab68b1cd0ad9b6eb7f/docs/brand/stagehand-lockup-midnight.svg) | Lichen hand truck and periwinkle crates. |

Run `bun scripts/render-studio-startup.mjs` from the repository root to regenerate the transparent terminal PNGs. All four wordmarks share the original baseline. The generator removes the Midnight backplate and crops the margins so enabled programs can sit beside one another on the terminal background.

The SVG metadata preserves the upstream icon and font notices. Producer, Publisher and Stagehand use Material Design Icons by Pictogrammers, distributed in Hack Nerd Font Mono v3.4.0. Producer’s notices are in its [original mark](../producer-mark.svg). Copydesk uses Font Awesome Free’s Pen Nib by Fonticons under CC BY 4.0. The outlined Studio family wordmarks use [Noto Sans Display Bold under SIL OFL 1.1](../OFL-Noto.txt).
