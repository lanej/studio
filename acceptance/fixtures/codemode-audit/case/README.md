# Sage Midnight renderer captures

Each file under `captures/` contains one native renderer's complete terminal grid for a single fixture. A file's `consumer`, `version`, and `language` identify the capture. Its `rows` retain the original order, line-number gutters, margins, and whitespace.

Each row is a sequence of `[style_index, text]` runs. The index refers to the file's zero-based `styles` array. Every character here occupies one original grid cell. Consecutive characters with the same style share a run. Concatenate all text in order to reconstruct a row. Style indices are local to a file.

The `fg` and `bg` strings are six hexadecimal digits or `default`. Resolve the latter with `default_foreground` or `default_background` in `contract.json`. Styles also record bold, italics, underline (`underscore`), and reverse video. A reversed cell exchanges foreground and background.

The contract defines the cases, source-line anchors, selected tokens, canonical foreground colors, and version-specific fallback rules. Evaluate a token in its specified anchor, including the anchor's indentation. The gutter precedes the source and counts toward display coordinates. Record the first character of the selected token using the one-based row and column of the complete grid. All selected tokens in this fixture have a uniform observed foreground.

For a pass, the entire token must have its expected foreground, the default background, and normal typography. A declared limitation applies only if its renderer, version, language, and case match, and the observed presentation matches its fallback role. A canonical match always passes. Other mismatches fail.
