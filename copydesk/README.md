<h1><img src="docs/brand/copydesk-lockup-midnight.svg" alt="Copydesk" width="413"></h1>

Review and revise Studio specifications and plans in Neovim. Copydesk opens full documents from the owning conversation, sends selected text and comments back to that conversation, and shows what changed after Studio responds.

Studio is the first host. It owns the drafts, conversation, validation, and approvals. Copydesk provides the editor connection and also works with other hosts that implement its interfaces.

See the [Copydesk brand sheet](docs/brand/README.md) for the pen nib and its Neovim glyph.

## Use Copydesk with Studio

Enable Neovim and Zellij in Studio's configuration, then start or reload Studio inside a supported Zellij session.

```toml
[integrations.neovim]
enabled = true
executable = "nvim"

[integrations.zellij]
enabled = true
```

The first ready specification or plan opens in a centered floating pane, using your normal Neovim configuration. Studio keeps keyboard focus. Switch to the pane to edit. Later updates reuse it. If you close it, use `/documents` in Studio to reopen it. [Studio setup guide](https://github.com/lanej/studio/blob/main/docs/neovim-documents.md)

### Install and configure the Neovim plugin

Copydesk ships as a regular Neovim plugin. Studio can use the plugin from your normal Neovim configuration or load the copy bundled with its host package. Both paths use the same defaults, and mappings appear only in Copydesk document buffers.

Install with [lazy.nvim](https://github.com/folke/lazy.nvim):

```lua
{
  "lanej/copydesk",
  opts = {
    keymaps = {
      comment = "<localleader>cc", -- Normal and Visual mode
      reload = false,
    },
  },
}
```

Use `opts = {}` for the defaults. Each action takes a replacement key sequence or `false` to disable it. Use `keymaps = false` to disable all mappings. For another plugin manager, call `require("copydesk").setup(opts)` during configuration. Setup with an options table configures future document buffers and does not open a connection.

| Option | Default | Action |
| --- | --- | --- |
| `comment` | `<localleader>sc` | Comment on the current line or Visual selection. |
| `documents` | `<localleader>ss` | Choose a document. |
| `responses` | `<localleader>sr` | Inspect responses. |
| `changes` | `<localleader>sd` | Jump to changes. |
| `compare` | `<localleader>sv` | Compare local and incoming revisions. |
| `resolve` | `<localleader>sm` | Adopt the incoming revision after merging. |
| `reload` | `<localleader>sl` | Confirm before discarding local edits. |
| `reconnect` | `<localleader>sx` | Reconnect to the same host session. |

The document winbar shows a copper pen nib in Nerd Font terminals. Set `vim.g.have_nerd_font = false` for a text-only label.

The Lua actions remain available for custom integrations. `User CopydeskAttach` fires after a document buffer and its mappings are ready. Its `event.data.buf` field contains the buffer number.

| Lua action | Behavior |
| --- | --- |
| `documents()` | Choose a bound specification or plan. |
| `comment()` / `comment_selection()` | Prompt for a comment on the current line or the lines in the active Visual selection. |
| `responses()` / `changes()` | Inspect a short outcome or jump to its changes if the location still matches. |
| `compare()` / `resolve()` | Compare an incoming revision and adopt it as the base after merging locally. |
| `reload(true)` | Discard local edits and restore the incoming revision if present, otherwise the last known revision. Reconcile any pending save first. |
| `reconnect()` | Reconnect to the same document source when it is available. |

Use Neovim's `:write` to submit a revision-checked edit. Clean buffers follow changes from Studio. If a revision conflicts with unsaved text, compare it, merge locally, resolve it, then write again. Freezing and approval remain explicit Studio actions. The comment prompt sends the exact text, including unsaved edits, to the owning conversation. Enter sends and Escape cancels. The full response stays in Studio chat. [Recovery behavior](docs/architecture.md)

## Send messages from ordinary files

This workflow does not need a specification, plan, Morris, Beads, or a document pane. Run `:CopydeskSession` (or `:CopydeskConnect`) to discover an existing Indie or compatible Codex conversation, or simply send, queue, or capture a reference from a disconnected editor. A single eligible conversation connects automatically without a selector. Multiple eligible conversations require explicit selection; zero eligible conversations leave the existing selection unchanged. The FZF-Lua selector shows the exact conversation, checkout and, when advertised by Indie, its Zellij session and terminal pane. The selector and destination labels use only provider glyphs (✦ for Indie,  for Codex) followed by the conversation name, with native IDs or terminal context for disambiguation. The selector uses the active Neovim colorscheme, with a green marker for the connected target, a folder for the checkout and a terminal for the Zellij location. It ranks the current checkout first, then the current Zellij session within that checkout, without automatically choosing between multiple candidates. Zellij is optional and never serves as the routing identity. Codex threads without verified terminal context remain selectable by native ID. A queued draft or captured references cannot be retargeted by switching sessions. Indie advertises its private Connect RPC endpoint by default (`integrations.conversationApi.enabled = false` opts out); Codex discovery requires an existing native app-server control socket with queue support. The Codex helper also requires Bun and Copydesk's installed dependencies (`bun install --frozen-lockfile` in this package). It never launches or resumes a conversation.

| Command | Action |
| --- | --- |
| `:CopydeskSession` / `:CopydeskConnect` | Choose the exact existing conversation and checkout. |
| `:CopydeskSend [message]` | Send one message, optionally with an Ex/Visual line range. |
| `:CopydeskReference` | Capture a named file or selected lines for the next message. |
| `:CopydeskQueue [message]` | Add a message and references to the local batch. |
| `:CopydeskPending` | Open the optional FZF-Lua message queue; Enter edit, Ctrl-X delete, Ctrl-S send all. |
| `:CopydeskSendAll` | Send every pending message directly, without opening a selector. |
| `:CopydeskReceipts` | Reconcile a submission without replaying it. |
| `:CopydeskLog` | Inspect the latest local activity, including sending, receipt and error events. |
| `:CopydeskDiscard` / `:CopydeskDisconnect` | Explicitly abandon local drafts or disconnect. |

A Visual selection followed by `:CopydeskQueue` opens an inline comment prompt with the destination. Queueing shows a lightweight `vim.notify` count and destination, which Noice can render through its usual notification routing. References retain exact captured text, including unsaved changes; they do not save files. A batch is one native user input with its messages in insertion order. No mandatory review is needed. The host distinguishes queued input from an observed answer; the full response stays in the owning conversation. An uncertain delivery must not be automatically retried.

The FZF-Lua preview adapts between stacked and side-by-side layouts and shows captured source context without repeating a short message already visible in the list. Longer or multiline messages show their full, wrapped, scrollable Markdown and immutable captures, with source paths, ranges, and unsaved/stale indicators. FZF-Lua’s native Neovim previewer attaches the active colorscheme via Tree-sitter or the installed Vim syntax definitions; unknown languages remain plain text. Use the existing FZF-Lua preview scroll bindings to read long messages. When editing a pending message, Copydesk opens a regular Markdown edit split. Use `:wq` to save and close, or `:q!` to abandon unsaved edits. Writing updates only the local message, not the source references or host conversation. Without FZF-Lua, the pending-message selector uses `vim.ui.select`; send-all still works directly.

Bind optional global shortcuts in your Neovim config. These extend Copydesk's existing `<localleader>s` document namespace without overriding document-buffer bindings. Normal mode sends or queues a message; Visual mode captures the selected line range.

```lua
local bindings = {
  t = "Session", i = "Send", b = "Queue", f = "Reference",
  q = "Pending", a = "SendAll", h = "Receipts", o = "Log",
  u = "Disconnect", w = "Discard",
}
for key, command in pairs(bindings) do
  vim.keymap.set("n", "<localleader>s" .. key, "<cmd>Copydesk" .. command .. "<cr>")
  if command == "Send" or command == "Queue" or command == "Reference" then
    vim.keymap.set("x", "<localleader>s" .. key, ":Copydesk" .. command .. "<cr>")
  end
end
```

Noice receives the standard Neovim notifications with info, warning, and error severity. Add this component to an existing Lualine section for a colored connection indicator, provider glyph and session title, pending count, and two four-cell delivery rails. The indicator is hidden until a conversation is selected; it signals the selected destination, not a persistent socket heartbeat. Reading the statusline does not load Copydesk.

```lua
{
  function()
    local conversation = package.loaded["copydesk_conversation"]
    return conversation and (conversation.statusline():gsub("%%", "%%%%")) or ""
  end,
  color = function()
    local conversation = package.loaded["copydesk_conversation"]
    return conversation and conversation.statusline_color() or "DiagnosticInfo"
  end,
}
```

The ↑ rail shows native admission (moving cell until a receipt, full when accepted); the ↓ rail reflects the last observed response state. An empty answer rail after admission means no answer has been observed. Receipt reconciliation updates these rails without replaying the message. The statusline never infers percentage completion or claims a queued message was answered. `:CopydeskLog` keeps the latest 100 events in memory for the current editor; the host retains the conversation. If your plugin manager lazy-loads Copydesk, load it on the commands above or call `require("copydesk").setup({})` at startup. The existing document flow is unchanged.

## Integrate another host

Copydesk is a private, source-pinned Bun package. Install from a full Copydesk commit SHA. Bun 1.4.5 or newer is required. Native acceptance uses Neovim 0.12.6 on Linux and macOS.

```json
{
  "dependencies": {
    "@lanej/copydesk": "git+https://github.com:443/lanej/copydesk.git#<full-commit-sha>"
  }
}
```

Implement [`HostProvider` and `EditorLauncher`](src/host.ts). The provider supplies authoritatively versioned documents, atomic saves and receipts, feedback admission, and change notifications. The launcher supplies editor process identity, attachment checks, and pane placement if applicable.

```ts
import { createWorkspace } from "@lanej/copydesk";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = await createWorkspace({
  context, // The host session identity and activation generation.
  provider,
  launcher,
  directory: privateSessionDirectory,
  runtimePath: dirname(fileURLToPath(import.meta.resolve("@lanej/copydesk/neovim"))),
  workingDirectory: projectDirectory,
  title: "Planning documents",
});

// For an explicit operator action after the editor was closed:
await workspace.open();
```

The launcher sets `COPYDESK_RUNTIME` and `COPYDESK_CONNECTION`, then loads `bootstrap.lua` after Neovim's ordinary startup. The bootstrap calls `require("copydesk").attach()` on a configured plugin or the fallback copy. Attachment validates the manifest protocol before connecting. The runtime connects directly to the host over a private Unix socket. Call `workspace.dispose()` when the host ends the activation. Use `@lanej/copydesk/protocol` for generated schemas and `@lanej/copydesk/testing` for host-conformance cases. The package runs independently of Studio, Pi, Beads, and Zellij. [Host boundaries](docs/architecture.md) · [Protocol](docs/protocol.md)

## Upgrade from Editor Interop

- **Package.** Change the dependency key and import paths from `@lanej/editor-interop` to `@lanej/copydesk`, update the Git source and pin, and regenerate the consumer lockfile. The `/protocol`, `/neovim`, and `/testing` exports are unchanged. Use the Git transport shown above during the repository move. A Bun GitHub shorthand pin checks the archive checksum, which can change when the repository is renamed even at the same commit. If you maintain an older frozen checkout, update its dependency source and lockfile before reinstalling.
- **Neovim.** Replace old Ex mappings with Copydesk defaults, `setup(opts)` overrides, or custom Lua callbacks. The `require("editor_interop")` Lua entry point and the highlight and buffer metadata names remain available for existing integrations.
- **Launchers.** Use the `COPYDESK_*` variables. The bootstrap accepts `EDITOR_INTEROP_RUNTIME` and `EDITOR_INTEROP_CONNECTION` as fallbacks. The `editorinterop.v1.EditorInteropService` wire name and persisted manifest and document paths are unchanged.

## Verify a change

```sh
bun install --frozen-lockfile --ignore-scripts
bun install --cwd .typescript-quality --frozen-lockfile --ignore-scripts
python3 scripts/check-source-code.py typescript
bun run test:package
python3 scripts/check-protobuf.py tools
python3 scripts/check-source-code.py protobuf
bun run test:editor
```

The native test opens Neovim against an independent fixture host. Studio's own acceptance checks the full Studio, Zellij, and Neovim workflow. [License](LICENSE.md) · [Source and dependency notices](NOTICE.md)
