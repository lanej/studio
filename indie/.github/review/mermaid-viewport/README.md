# Mermaid viewport acceptance

Native PTY evidence from `MERMAID_VIEWPORT_CAPTURE=/tmp/mermaid-frame bun acceptance/mermaid-viewport.ts --direct` with Mermaid CLI 12.2.0 and Sage Midnight. These images reconstruct the observed terminal cells and actual Kitty PNG placement (including cropping); they are not screenshots of Zellij. The wide and narrow frames use the same tool result.

- 200×32: LR, 155×16 cells; returning to this size selects LR again.
- 80×32: TD, 53×27 visible cells; the remaining image is available by scrolling.
- 25×32: no illegible raster; the SVG and source links remain.

The live Zellij test remains to be verified: the local sandbox rejected its server Unix socket bind. CI runs the Zellij acceptance using a pinned Mermaid CLI.
