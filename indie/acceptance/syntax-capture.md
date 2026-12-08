# Native syntax component capture

`syntax-capture.ts` exports the ANSI rows returned by Studio's production Pi components for an explicit UTF-8 source and Pi theme. It supports Python, TypeScript, JSON, TOML, YAML, Bash, and Zsh. An external auditor can compare the captured cells against an independent semantic contract; Studio does not import that contract or depend on a Dotfiles checkout.

Use Bun satisfying `package.json`'s runtime minimum, install the locked dependencies, and run from a Studio Git checkout:

```sh
bun acceptance/syntax-capture.ts \
  --source /path/to/fixture.toml \
  --language toml \
  --theme /path/to/generated/pi.json \
  --surface codeblock \
  --width 112 > codeblock.json
```

All five arguments are required. `--language` accepts `python`, `typescript`, `json`, `toml`, `yaml`, `bash`, or `zsh`; `--surface` accepts `codeblock` or `tool-output`; `--width` is an integer from 8 to 1000. The theme must use Pi's JSON theme format. The bundled `resources/sage-midnight.json` is also a valid explicit input; a Dotfiles `generated/sage-midnight.json` intended for another consumer is not the Pi export.

## Production paths and scope

The `codeblock` surface passes a fenced source message to `AssistantMessageComponent`, which renders through Pi's `Markdown` and native `highlightCode`. The fence is longer than any backtick run in the source, so literal fence text stays inside the code block. The assistant's native code rows retain their terminal-default background.

The `tool-output` surface passes the same source text as a completed successful read result through Studio's `modelToolRenderers` read composition and skill middleware, then renders the expanded `ToolExecutionComponent`. The deterministic display filename `syntax-fixture.py`, `.ts`, `.json`, `.toml`, `.yaml`, `.sh`, or `.zsh` uses the Studio registry’s first declared extension for the requested language. Pi’s native read renderer resolves that extension itself. The input fixture can have any extension. The outer component supplies `toolSuccessBg`; the capture does not fill or recolor its output.

The capture mode is `native-component`: it exercises production component rendering without executing a read tool, requesting a model response, starting a terminal, or opening a session. The component's UI host suppresses scheduled terminal redraws because the harness calls `render(width)` synchronously. This receipt does not establish that an installed or running Studio session loaded the same version or theme; use the existing native terminal acceptance for that claim. Streaming, collapsed tool output, model-specific tool argument translation, and interactive resizing are outside this capture.

The receipt records the language actually passed to Highlight.js and the registered grammar name. A Zsh fence requests `zsh`, while Pi’s read renderer selects `bash` for a `.zsh` path. Both select the same Bash grammar in Highlight.js 10.7.3.

Pi loads its deferred native grammars before capture. A passive Highlight.js plugin observes the actual production calls and rejects absent, unfinished, or failed highlighting. Unknown languages, invalid inputs, and caught native highlighter failures produce a nonzero exit with diagnostics on standard error and no success receipt. The harness returns native wrapping and typography unchanged; an auditor must treat missing or split fixture anchors as incomplete evidence rather than passing them.

[Studio capability inspection](../code-intelligence/languages/inspect.ts) exposes `inspectLanguageCapabilities(id)` for canonical Studio IDs. Its independent `highlighting` and `parsing` results report `not-declared`, `asset-unavailable`, `failed-to-load`, or `ready`, with backend and grammar key or asset plus a reason on failure. The probe exercises native grammar registration or parser compatibility. This capture additionally witnesses the actual rendering call and ANSI rows from a named production surface.

## Receipt

Standard output contains exactly one JSON object followed by a newline:

```json
{
  "schema": 1,
  "mode": "native-component",
  "surface": "codeblock",
  "language": "toml",
  "width": 112,
  "source": { "sha256": "<SHA-256 of exact input bytes>", "bytes": 123 },
  "theme": { "sha256": "<SHA-256 of loaded Pi JSON bytes>", "name": "sage-midnight" },
  "highlight": { "language": "toml", "grammar": "TOML, also INI" },
  "native": { "engine": "highlight.js", "version": "10.7.3", "pi": "1.8.0", "pi_tui": "1.8.0" },
  "studio": { "revision": "<full Git commit>", "dirty": false },
  "ansi_rows": ["<unmodified component row>"]
}
```

CLI rendering is explicitly truecolor. The programmatic capture also accepts `colorMode: "256color"` for the reduced-color acceptance check. ANSI rows retain native escape sequences, including background resets and assistant shell-integration markers. Source hashes identify the original file bytes, including trailing newlines; the normal component may omit a trailing blank row or expand tabs. Theme hashing is checked across the native loader. Runtime versions come from the loaded Highlight.js core and installed Pi packages; Studio identity names the checkout and reports uncommitted source changes. Do not interpret `native.version` alone as the entire renderer identity: Studio's pinned Pi patches and the supplied theme also affect presentation.

Run the focused checks with `bun test tests/syntax-capture.test.ts` and the strict repository checks with `bun run check`. The focused suite invokes the CLI for both surfaces and all declared languages, checks independent string ink and native backgrounds, verifies source/theme binding and wrapping, and demonstrates that native highlighting failures cannot become successful plaintext receipts.
