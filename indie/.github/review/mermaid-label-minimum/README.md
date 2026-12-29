# Minimum displayed Mermaid label size

Observed native PTY output, reconstructed from terminal cells and the actual Kitty PNG placements using the Sage Midnight theme. These are native PTY captures, not screenshots of Zellij. The pink FILE HINT label is the measurement probe.

| Viewport | Default minimum (20 px terminal cell height) | Presentation |
| --- | --- | --- |
| 200 × 32 | 18.00 px nominal em; 12 px capital ink | LR |
| 80 × 32 | 18.23 px nominal em; 12 px capital ink | TD, vertically scrollable |
| 25 × 32 | No undersized inline image | Horizontal/vertical pan at readable scale |
| Return to 200 × 32 | 18.00 px nominal em; 12 px capital ink | LR |

Changing only the presentation minimum to 1.1 cell heights yields 22.18 px nominal em and 14 px capital ink at 200 and 80 columns. At 25 columns, the inline preview still declines to shrink and the pan view works.

Reproduce with `MERMAID_VIEWPORT_CAPTURE=/tmp/mermaid-label bun acceptance/mermaid-viewport.ts --direct`. In live Zellij acceptance the test decodes the actual RGBA image forwarded to the host terminal (including zlib compression), measures the colored glyph pixels, checks the full placement size and checks panning at 25 columns. CI records the terminal protocol capture.
