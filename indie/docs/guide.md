# Studio guide

[Studio overview and quick start](../README.md)

Use this guide for detailed setup, everyday commands, planning, task execution, and development checks. Start with the [README](../README.md) for a short introduction and the first session.

| Find | Sections |
| --- | --- |
| Installation and configuration | [Install](#install), [optional integrations](#optional-integrations), [shell completion](#shell-completion) |
| Everyday coding | [Start a session](#start-a-daily-driver-session), [working directory](#working-directory), [session forks and prompt loops](#session-forks-and-prompt-loops) |
| Exploring a question | [Inline charts](#visualizations-in-the-conversation), [C4 diagrams](#diagrams-in-the-conversation), [Mermaid](#editable-mermaid-diagrams), [specialist conversations](#delegation-and-archives) |
| Planning and approval | [Native OpenSpec discovery](#native-openspec-discovery), [discovery and approved work](#discovery-and-approved-work) |
| Tasks and models | [Inspection and model settings](#task-inspection-and-global-model-settings), [model-facing coding tools](#model-facing-coding-tools) |
| Execution and delivery | [Run a bead locally](#run-a-bead-locally), [deliver through Publisher](#deliver-through-publisher), [delegation and archives](#delegation-and-archives) |
| Editing and presentation | [Code intelligence](#code-intelligence), [themes](#headland), [idle compaction](#idle-compaction), [rendering diagnostics](#diagnose-terminal-rendering) |
| Development | [Package layout](#package-layout), [checks](#checks), [standalone acceptance](#standalone-acceptance) |

Start Indie in any checkout and ask it to read code, make a change, run commands, or verify a fix. Ordinary coding runs directly in the Pi session. For task-bound work, Studio can also run an existing Beads task in an interactive Pi lead session, guide it in Zellij, and inspect the result from another terminal. Beads owns the task and the native worktree manager allocates its checkout. Studio uses one global model profile across all checkouts.

Studio also provides Headland, the task browser and idle compaction. The [runtime guide](../RUNTIME.md) covers independent discovery, approved background work, Pi-owned Publisher delivery, and recovery.

The optional [Neovim document workspace](neovim-documents.md) opens full specifications and plans in a companion Zellij pane. Save edits back to Studio or send selected text with a short comment; responses stay in Studio chat with compact outcomes and change navigation in Neovim.

## Package layout

`cli.ts` is the CLI entrypoint. Pi loads `extension.ts` for the daily lead and `worker-extension.ts` for a task-bound session. The task-bound host composes managed lead controls from `lead/extensions/managed.ts` and worker submission from `worker/extensions/submission.ts` according to the session's role.

Both leads register Morris through [`lead/extensions/socrates.ts`](../lead/extensions/socrates.ts). The task browser is composed in [`tasks/panel.ts`](../tasks/panel.ts). For capability ownership and role extensions, see the [Studio architecture guide](architecture.md). For terminal layout, semantic colors and the review pattern, see [UI composition](ui-composition.md).

## Install

With [dotfiles](https://github.com/lanej/dotfiles/blob/master/docs/pi.md#install), select `workstation` or set `tools.studio = true`, then run `make install`. Use `make studio-install` from the dotfiles checkout for a Studio-only installation. Dotfiles resolves selected projects' minimum runtime requirements, provisions a shared Bun when needed, and delegates to this project's installer; existing source revisions, local work, and Pi settings are preserved. Set `tools.studio = false` to disable installation without uninstalling Studio.

For standalone installation, provide Bun 1.4.5 or newer on `PATH`. The `engines.bun` minimum in `package.json` is authoritative; an already compatible runtime is used as-is:

```sh
git clone https://github.com/lanej/studio.git ~/src/studio
cd ~/src/studio/indie
bun install --frozen-lockfile --ignore-scripts
bun run install:local
```

Installation places `indie` in `~/.local/bin` and registers its package at `~/.local/lib/indie` with Pi. The package contains the pinned Pi host, extensions and resources. Indie’s launchers use Bun from `PATH` and check its minimum before loading application code. Indie preserves providers, models, credentials, unrelated packages and independently installed themes. An upgrade migrates the retired bundled theme to Headland. `PI_CODING_AGENT_DIR` selects an alternate Pi directory. `STUDIO_PREFIX` changes the installation prefix.

Close sessions using this installation before upgrading. A successful installation replaces the package at the same path. When migrating from the old release store, Studio replaces verified, inactive packages it owns with links to the fixed package. The links keep other Pi profiles working and take up no extra package storage. Unfamiliar or modified files are preserved. Existing `[installation.releases]` settings are ignored and can be removed from TOML. Relaunch Pi when ready.

For development, `bun run configure` registers this source package without installing it. `bun run check:build` validates the CLI source graph without creating an executable with an embedded runtime. `scripts/indie` runs the CLI source, and `scripts/pi` starts the pinned native Pi host; both use Bun from `PATH`. Managed hosts and delegated children use Bun; Node/npm are not required by this package. Indie’s launchers select the bundled Bun configuration and disable dotenv autoload before the runtime check and application entry, so checkout preloads cannot run ahead of Pi trust checks. Explicitly inherited environment variables remain available. The integration tools below are optional; installation does not provision them.

The project-owned updater adapter is `scripts/lifecycle.mjs`. Once the separate checkout is registered with the workstation updater, use `project-update pull studio` to fetch source and `project-update build studio` to validate and install it. Close sessions that may be using the installed package before building. If Studio cannot establish which package a running Pi loaded, it defers replacement.

Native managed Pi hosts expose their loaded package and shared Bun executable identity. Guarded activation supports conversation checkpoints and exact transcript and branch restoration. Terminal-owned restoration goes through Zellij without replaying interrupted work. Legacy hosts, active native subprocesses, and sessions without a persisted conversation remain intact and report incomplete status 3. See [activation contracts](../ACTIVATION.md).

Dotfiles registers this checkout as `studio`; its updater and installer use the environment's shared Bun and read `package.json` for the minimum. The [dotfiles registry](https://github.com/lanej/dotfiles/blob/master/config/project-updates.toml) owns that registration. Project requirements can raise the shared minimum without changing Studio's bootstrap or installing a private runtime.

Export standalone source with `bun scripts/export.ts /path/to/empty-destination`. See [source provenance and integration ownership](../EXTRACTION.md).

After a Morris handoff, or in a managed lead, `/tasks` opens a task browser in the command area with keyboard focus. Use `/tasks ID` to inspect a bead directly. At wider sizes the tree and inspector sit side by side. Narrow terminals show one at a time. By default, use **j/k** or the arrows to move, **Enter** to inspect, **Tab/Shift+Tab** to select links or disclosures, and **Left** to return to the tree. **Esc** or **q** closes the browser and returns to the lead draft. The browser refreshes every five seconds, preserves your place, and retains the last observation with an error if the refresh fails. Press **r** to refresh immediately. Briefs, acceptance criteria, reviewer findings, dependencies, and execution receipts are available in the inspector. **Right** focuses the managed Pi pane for a live interactive attempt.

Use `/panes` to open the pane picker. Its default keys are **w** for Workers, **t** for Tasks, and **s** to toggle status. Studio leaves the global pane-opening and status shortcuts unbound, including **Ctrl+Space**. To open a pane during a draft, bind a free key to `openPicker`, `openWorkers`, `openAgents`, `openTasks`, or `toggleStatus` under `[keybindings.lead]` in your Studio config. Run `/reload` to apply changes. A binding accepts one key, a list of aliases, or `[]` to disable it. The [example configuration](../config.example.toml) lists the pane controls and defaults.

![Centered task browser over a lead with an unsent draft](assets/task-status-panel.png)

The footer keeps Indie’s four-pointed star at the bottom left, followed by the linked-worktree mark when applicable and the current directory using [shortpath](https://github.com/lanej/dotfiles/blob/master/tools/shortpath/README.md) when it is on PATH. Colored glyphs mark the lead mode and reasoning level alongside the bead ID and model. The same row fits Git changes, the Publisher-tracked PR, context usage, cumulative session tokens, and estimated session cost as space allows. ↑ marks input, including cached tokens, and ↓ marks output. A brain glyph in parentheses marks the thinking portion of output. A dash marks an unavailable thinking count and ≥ marks a partial total. GPT model IDs show a provider glyph, version, and variant glyph for Sol, Luna, Terra, and Astra. The star stays visible as the path truncates and secondary fields collapse, and other extensions retain their status lines. Startup hints, resource listings, zero-usage counters, and the permanent compaction-policy line are hidden. Bash tool cards highlight command names and flags in simple and compound command lines, including pipelines, redirections, and command substitutions. Quoted text and redirection targets keep their Bash syntax colors. Unsupported shell forms retain generic Bash coloring. Code from Pi’s grep tool and supported `rg` and `sed` shell tool calls uses the active syntax theme. Pi’s output folding and truncation remain available. Actionable errors remain visible.

Local model shell calls in the interactive transcript use terminal output by default on supported macOS and Linux hosts. A command such as `git status --short` chooses its usual terminal colors. With Headland, Git’s default unstaged `M` appears in rose and the filename uses the normal foreground. An inner pipeline or redirection still controls where its command writes. For example, `git status --short | cat` gives Git a pipe. Programs such as `ls` can also choose a different layout when they see a terminal.

Use `output_mode: "pipe"` on a shell call when its output will be parsed, or start the session with `STUDIO_SHELL_OUTPUT=pipe` to use pipes throughout. Headless calls use pipes by default. Terminal capture keeps command input noninteractive and sets the Git and general pagers to `cat`. The shell card renders native text styles. The model receives the command text with terminal styling removed for displayed calls.

In a shell tool call, a heredoc delimiter can name its language. For example, `cat <<'PY'` highlights Python, `cat <<'MD'` renders Markdown, `psql <<'SQL'` highlights SQL, and `cat <<'SHELL'` highlights shell source. Tags are case-insensitive. When the delimiter has no recognized language, a `cat` command writing stdin to a literal filename uses that file's language: `cat >> policy.py <<'EOF'` also highlights Python. An explicit language tag takes precedence over the filename. Studio also recognizes a GitHub issue or PR body supplied with `--body-file - <<'EOF'`. Press `Ctrl+O` to show the original command and both delimiters. The body keeps its language’s syntax highlighting, including in tab-indented heredocs.

![Expanded shell call showing a Python heredoc in Headland](assets/expanded-python-heredoc.png)

Press `Ctrl+O` to expand a file read. Studio renders `.md` and `.markdown` documents with the active Markdown theme and uses Pi’s source highlighting for other file types. For a line range, the header shows the requested range. If the range or Pi’s output limit leaves more lines to read, the next offset appears below the source in muted text. When an output limit cuts a Markdown document short, Studio formats the retained excerpt and shows Pi’s truncation warning. Pi keeps its compact skill label for `SKILL.md` and its diagnostics for errors and output-size limits.

Expanded Markdown reads display local PNG, JPEG, GIF, and WebP images in document order on a graphics-capable terminal with image display enabled. Relative image paths start in the Markdown file’s directory. Assets may live anywhere in the Git working tree containing the session directory, even when Studio starts in a subdirectory. Outside Git, Studio uses the session directory as the boundary. For a document outside the working tree, Studio looks within the document’s directory and its descendants. After `/cd`, earlier reads use their original directory. If an older session omitted that directory, Studio shows the alt text.

Missing assets, remote URLs, text-only terminals, and table cells show the Markdown alt text. To keep large documents responsive, a read previews up to 32 image placements within a shared byte budget. Fenced code and inline code keep their literal source. To preview a generated PR attachment on a graphics-capable terminal, read the image file before uploading it. A Markdown image reference inside a displayed shell command remains part of the command text.

### Diagrams in the conversation

A lead can show software architecture in two C4 views. **System context** shows the system in scope, the people who use it, and the other systems it talks to. **Containers** opens that boundary to show the applications and data stores inside, with labeled connections and known protocols. Both views come from the same model. For example, ask “Show the system boundary for parcel tracking, then let me inspect how carrier events reach the scan store.”

Use `/diagram` to explore the latest architecture in the current conversation branch. Press ↑ or ↓ to select an element and Tab to switch between system context and containers. If the labels crowd the graph, Studio keeps the connections visible and moves the longer text into the details. Larger diagrams pan to follow the selection. Press → for the full name, responsibilities, incoming and outgoing relationships, and any supplied protocols. Press Escape to return to the graph or list. When the lead asks you to choose an element, Enter submits your selection. Escape from the graph or list dismisses the question. You can reopen the architecture after resuming the conversation.

Press `v` to switch between the graph and a list of relationships for the same selection. To change this shortcut, set `list` under `[keybindings.diagram]` and run `/reload`. An existing diagram shortcut bound to `v` takes precedence over the default. Set `list = []` to disable the toggle.

[System context at 160×40](assets/diagram-scoped-context.png) · [Containers at 80×24](assets/diagram-scoped-containers.png)

### Editable Mermaid diagrams

For a diagram you can edit or share, ask the lead to render Mermaid. For example, “Render a sequence diagram showing how a merchant handles a webhook retry after the acknowledgment is lost.” The lead supplies standard Mermaid source. Studio saves the editable `.mmd`, a scalable SVG and a PNG under `$STUDIO_STATE_DIR/artifacts/mermaid` (the default state directory is `${XDG_STATE_HOME:-~/.local/state}/studio`). The tool result links to the files and retains a preview in the conversation.

For top-level TD/TB/LR flowcharts, Indie also renders the alternate direction and chooses a readable fit when the pane changes size; request a fixed layout to preserve the supplied direction. If the diagram is taller than the viewport, Indie can scroll vertically without shrinking it to fit.

By default, Indie keeps the smallest diagram label at a nominal font size of at least 90% of the terminal cell height. It accounts for whole-cell placement and PNG resolution. Set `display.mermaid.min_label_cell_ratio` in `config.toml` (0.5–2.0) and start a new Indie session to change this presentation minimum, including retained diagrams. It does not change the Mermaid source, SVG or export cache key. Image width is an inline maximum, not permission to shrink below the label minimum.

If neither direction fits the available width, use `/mermaid` to select a rendered diagram and pan it with the arrow keys at readable scale; Escape returns to the conversation. If the raster cannot satisfy the minimum or exceeds the image budget, open the full-size SVG instead. The preview links correspond to the displayed orientation and the original source remains available. Expand it to see the full paths.

Exports use the bundled Headland palette for dark surfaces, readable labels and structural lines. Identical source and render settings reuse the saved images; palette changes create a new export while preserving the editable source and previous images. See the [editable webhook example](assets/webhook-redelivery.mmd) and [rendered SVG](assets/webhook-redelivery.svg), or the [grouped review flow](assets/mermaid-review-flow.mmd).

Rendering requires [Mermaid CLI](https://github.com/mermaid-js/mermaid-cli) (`mmdc` on `PATH`) with a working browser. Studio first uses Puppeteer’s existing browser configuration and cache. If its bundled Chrome is missing, Studio searches absolute `PATH` entries and standard Chrome/Chromium installation locations, including macOS applications, then retries with the same export settings. An explicit `PUPPETEER_EXECUTABLE_PATH` remains authoritative; repair that path if it is invalid. Discovery does not download a browser or change its sandbox settings. Studio starts the renderer only when the lead calls the Mermaid tool. Mermaid diagrams can refer to external images, which the local browser may fetch during export. Drafting and the C4 inspector work without it. If the renderer is missing or rejects the source, Studio returns the saved `.mmd` path and the diagnostic. The PNG displays inline in Kitty and in Zellij panes that confirm Kitty graphics support. Terminals without a compatible image protocol still show the files. [View the diagram in a running Studio terminal](assets/mermaid-sage-terminal.png).

### Inline image size

In Studio’s terminal, inline tool images use their native pixel size when they fit. Press `Ctrl+O` to expand tool output and magnify smaller images to fit the pane. To use a fixed width, open `/settings` and change **Image width** from **auto** to a column count. A monochrome Nerd Font brain icon marks each thinking block. When Pi retains the effort or thinking token count for a response, the first visible block shows those details in both its folded and expanded states. Expanded thinking reflows to the available conversation width. Click a block to fold it individually, or press `Ctrl+T` to toggle thinking across the conversation.

### Configuration files

Run `indie config --example` for a TOML example or `indie config` to print your effective settings as TOML with the selected path in a comment. Add `--json` to either command for JSON output. Studio reads `${XDG_CONFIG_HOME:-~/.config}/studio/config.toml` first and falls back to `config.json` when TOML is absent. Set `STUDIO_CONFIG` to select an explicit TOML or JSON file. If you already use JSON and switch to TOML, carry your existing settings over to the TOML file. Studio reads one file. Without a default configuration file, Studio uses its built-in defaults. A missing explicitly selected file is an error. Configuration inspection and `indie skill` need no services or credentials.

## Start a daily-driver session

Run `indie` or `indie lead` from the directory where you want to work. Studio opens its bundled Pi host in the current terminal and loads the Studio extension. A bead, Zellij, and the worktree manager are not required. Pi retains its normal session persistence, project trust checks, provider authentication, and model selection. With a global profile configured, a plain `indie` or `indie lead` launch starts with its lead model. Explicit Pi arguments keep their native behavior. Use `/studio-profile` without arguments to apply the global lead model in an existing session.

Press **Ctrl+Enter** to start a new line in your prompt. Use **Ctrl+J** if your terminal sends **Ctrl+Enter** as **Enter**. The editor highlights Markdown as you type and keeps the punctuation visible and editable. Press **Enter** to send the whole draft. An explicit `tui.input.newLine` in Pi’s `keybindings.json` overrides these defaults.

Press **Ctrl+G** to edit the current draft in an external editor, or start one with `/edit-prompt [text]`. Save and close the editor to return the Markdown to the prompt for review. Quitting without saving leaves the draft alone. Remap `app.editor.external` in `keybindings.json` if Zellij captures **Ctrl+G**.

Inside Zellij, set `integrations.zellij.enabled = true` to open prompt edits in a regular tiled pane. Zellij chooses the split direction. Set `promptPane = "floating"` under `[integrations.zellij]` for an overlay, or omit the setting to use `"tiled"`. Indie reads it each time you open a prompt. The layout of specification and plan documents is independent. The pane uses the configured Neovim when `integrations.neovim` is enabled and Pi’s external editor otherwise. If Zellij is unavailable or disabled, Pi opens the editor in the current terminal.

While the daily lead is working, type “preserve the upstream rename” and press **Enter** to steer the current task. Your correction reaches the next model response after the current response and its tool calls finish. Type “review the final diff” and press **Alt+Enter** to queue a separate follow-up. Pi sends that message when the current task finishes. **Alt+Up** brings queued input back to the editor so you can revise it before sending. On macOS, Pi displays Alt as Option. Run `/hotkeys` to see the effective bindings for your terminal and any customizations.

In the daily lead editor, **Ctrl+P** and **Ctrl+N** move through submitted prompts across Studio projects and sessions. Moving forward past the newest result restores the draft. Open fuzzy search with **Ctrl+R** or `/history [query]`. Type part of a prompt to filter the list. Search supports fzf patterns such as `^test !flake` to find prompts starting with `test` and exclude matches containing `flake`. The query appears above the matches, and the highlighted prompt and caret stay in the editor. Press **Enter** to recall it for editing, or **Esc** to return to the draft and its cursor position. **Ctrl+L** opens Pi's model picker.

In the history picker, **Ctrl+P** and **Ctrl+N** cycle through matches. Search ignores case until the query uses an uppercase letter. Match and selection colors follow the shared Dotfiles picker theme. Multiline and long prompts open a bottom preview automatically, and **Ctrl+/** toggles it. **Alt+Left** and **Alt+Right** pan long lines, and **Ctrl+J** and **Ctrl+K** scroll through the original lines.

Studio records the latest 2,000 distinct prompts up to 64 KiB each in `studio-prompt-history.sqlite` inside the active Pi agent directory. The shared history starts recording when this version is loaded. Managed leads and `--no-session` retain Pi's local history. Explicit Pi keybindings take precedence, including empty history-action arrays. Studio applies its defaults in memory on startup and reload. With a custom Pi editor, use `/history` for global recall.

Use `indie lead` to pass native Pi options or an initial prompt. Place Pi options after `--` so they reach Pi, including its own help:

```sh
indie
indie lead -- --continue
indie lead -- --resume
indie lead -- "Help me understand this project"
indie lead -- --help
```

`indie resume BEAD_ID` resumes a managed Beads lead; `indie lead -- --resume` opens Pi's session picker for ordinary conversations. Daily-driver sessions use the current checkout. Starting a bead with `indie start BEAD_ID` retains the managed checkout workflow below.

Run `bun acceptance/shell-header.ts --output /path/to/captures` to verify retained Bash tool headers in native Pi without executing the displayed commands. See the shell header at [128 columns](assets/shell-header-128.png) and [60 columns](assets/shell-header-60.png). See also the [wide search output](assets/sage-search-output-128.png) and [narrow search output](assets/sage-search-output-60.png).

<a id="sage-midnight"></a>

### Headland

Headland is the bundled theme and the default for new Indie installations and managed Producer workers. Select `sage-midnight` in Pi’s `/settings` to restore it after trying a different Pi theme. Tool responses use a darker green surface than user messages. Angled dividers separate the directory, Git status, and model usage on the Sage footer. The token counters use blue for input and green for output. The footer uses the active reasoning level’s color for its effort glyph and thinking count. Each thinking block uses the color of its recorded level. Hack Nerd Font Mono renders its Octicon marks for Git counts, worktrees, tracked pull requests, task modes, and context usage. Syntax-highlighted Lua uses dusty rose for `nil`. Fenced Markdown blocks show their language above the code when the author specifies one.

![Native Headland discovery review with a selected task, graph connectors, and Git status in the footer](assets/sage-discovery-review.png)

## Visualizations in the conversation

[Try a two-year comparison](../README.md#compare-two-series-in-the-conversation) with eight sample values.

Indie encourages the lead to plot numeric comparisons, populations and trends even when you don’t explicitly ask for a chart. The renderer supplies the Headland (`sage-midnight`) background and default text color. Use matching SVG classes `fill1` through `fill6` for marks and `line1` through `line6` for strokes, plus `grid` for guides. Ask for text only to skip the graphic.

Ask “Plot weekly signups for the last quarter,” then “Compare them with last year on the same axes.” Supply the data or tell the lead where to find it. Indie shows each finished graphic directly in the conversation on terminals with inline images enabled. The editor stays available. A text summary and a link or path to the saved PNG accompany the image, including on terminals without graphics support.

Use `/visualization` to show the latest saved result on the current conversation branch, including after resuming a session. To redisplay an earlier revision, expand its result with `Ctrl+O` and pass the filename without `.png` to `/visualization`. Indie checks the saved file against the revision before redisplaying the recorded image. If the file is missing or changed, the original preview remains in the conversation. Move a changed file aside before asking the lead to render the same image again.

The model chooses between `show_insight` for explaining a finding and `render_svg` for displaying supplied or requested artwork. Claude sees `ShowInsight` and `RenderSVG`. Both accept a title, summary and one static SVG. Indie renders it in a WebAssembly worker without launching a browser or subprocess. Use simple shapes, paths and text with explicit dimensions and inline styling. Keep the SVG within 128,000 characters, 2048 × 1600 and two million pixels, and the PNG within 1 MiB. HTML, scripts and external resources are unsupported.

Each distinct PNG is saved under `$STUDIO_STATE_DIR/artifacts/visualizations`, which defaults to `${XDG_STATE_HOME:-~/.local/state}/studio/artifacts/visualizations`. The saved image and conversation history can contain the supplied data. For sensitive populations, ask the lead to aggregate locally and include only the totals.

### Keep a dashboard beside chat

In a normal Indie session, ask “Open a workspace dashboard for weekly signups of 12, 18, 26 and 14.” Then ask “Keep that chart and add last year’s 14, 10, 18 and 11 in a second pane.” Indie can update a named chart in place, open a tab, or move the conversation. It sees your current layout on each turn. The workspace starts empty. Use fullscreen mode with images enabled and at least 108 columns by 22 rows available after the Morris sidebar for the split view. Smaller or text-only terminals show summaries.

Use `/workspace latest` to pin the latest saved inline visualization. During Morris planning, Indie offers the model workspace controls only once a chart is present. You can pin an inline chart during planning or open a dashboard before starting Morris. Use `/workspace hide` and `/workspace show` to collapse and restore your layout. You can also ask Indie to dismiss the panel. Updates leave a hidden panel hidden. If you move the selection while Indie is answering, it must inspect the new selection before retrying an edit. A failed update keeps the previous chart.

Each unvisited branch starts empty. Return to one of the last three inactive branch tips in the same conversation to restore its layout and images. Switching conversations or reloading clears these in-memory views.

Enter `/workspace` for navigation. Use `h j k l` to focus, `H J K L` to swap, `Ctrl-w x` to exchange, `s` to split, `q` to close a split, `z` to zoom and `+` or `-` to resize. Use `tc` for a new tab, `t1` through `t6` to select one and `tx` to close it. Cycle buffers with `,bi` and `,bo` or select by number with `,bb`. Press `i` to type again. With Zellij integration enabled and the Indie-aware navigation plugin installed, use Ctrl-h/j/k/l to move through Indie and into adjacent Zellij panes.

## Web research

Web access is enabled by default for ordinary interactive lead sessions and is independent of the selected inference provider. This includes the ordinary lead conversation opened by `producer lead`, but not Producer execution agents, managed task leads, or isolated Explorers.

Indie asks Pi to load [pi-web-access](https://github.com/nicobailon/pi-web-access/tree/4427fb2044adcd176ced091dc82ff787f3b039ff) at a fixed Git revision. Pi manages its installation and cache; a first online launch needs Git and access to GitHub and the package registry. Indie uses its environment Bun for the extension’s dependencies when Pi’s `npmCommand` is unset. The pinned source contains retrieval-only mode, which Indie enables for the launched host. The extension supplies native search, source retrieval, and stored search results, including structured results for Code Mode. Use a new session if a previously recorded tool selection does not include these tools.

To disable automatic web extension loading, set the following in the global Studio configuration and restart:

```toml
[lead.tools]
web_access = false
```

Headless JSON, RPC, and print sessions skip automatic loading. Indie also skips it for native `--offline` (including `PI_OFFLINE=1`), `--no-extensions`, `--no-tools`, metadata-only commands, and task-bound sessions. These settings control the default extension only; they are not a general network sandbox.

On [supported AWS regions and models](https://docs.aws.amazon.com/bedrock/latest/userguide/web-search.html#web-search-regional-availability), Indie replaces the active `web_search` tool with Mantle hosted search in ordinary interactive leads. Custom endpoints, unsupported regions and models, and explicit tool selections without `web_search` retain their existing tools. Supervision turns follow the approved handoff's tool restrictions. The request uses the current model's Mantle authentication and sets `external_web_access: false` to keep retrieval within the AWS index and cache. The caller needs Bedrock web-search Search and Fetch permissions. The transcript retains citation titles, URLs, spans, search activity, and reported usage. Completed answers show a source list. Hosted search is separate from Code Mode. Indie leaves native AWS errors visible and does not retry the request through a third-party search provider.

Choose a search provider explicitly in the upstream configuration (`web-search.json` in Pi's agent directory, normally `~/.pi/agent`). For an initial public-web-only Exa setup with direct page retrieval:

```json
{
  "provider": "exa",
  "webSearch": { "allowedProviders": ["exa"] },
  "fetchRouting": { "providers": ["http"], "allowRemoteHostedProviders": false },
  "fetch": { "defaultMode": "readable", "allowedModes": ["readable", "raw"] },
  "githubClone": { "enabled": false },
  "githubPrIssue": { "enabled": false },
  "allowBrowserCookies": false
}
```

Merge these settings into an existing file rather than overwriting it. Exa can be used with its keyless MCP search; configure credentials and other approved providers according to the [upstream guide](https://github.com/nicobailon/pi-web-access#install). Search queries and fetched URLs leave the local machine; use only approved providers and public information. Retrieval-only is a model-call restriction, not a network sandbox or a guarantee about a provider's internal processing. The default extension executes third-party code with the interactive user's permissions. Do not grant it implicitly to unattended workers or delegated agents.

Existing personal or project Pi package declarations remain independent, as do explicit native Pi extension arguments. Producer execution agents and isolated Explorer sessions are not changed by this lead setting.

For a credential-free native registration smoke test with the pinned extension installed through Pi, run `STUDIO_TEST_WEB_ACCESS=default bun acceptance/pi-resources.ts`. The test also accepts `disabled`, `headless`, `offline`, `no-extensions`, and `no-tools` scenarios. It checks the exposed retrieval tool definitions and the retrieval-only marker without querying a live search provider.

## Attendance

Studio conversations start Attended. When a Morris discovery is selected, the footer displays **¶ Morris** and adds **Unattended** when operator input is disabled. Use `/attendance unattended TASK` to start a task in the same conversation without user interaction. Use `/attendance unattended` during a turn to switch its mode without restarting it. A consequential decision retains its question in the transcript and pauses the affected work. Switch back with `/attendance attended` before answering or sending guidance. Existing permissions still apply.

Delegated work starts Unattended. In the worker view, press **a** to switch to Attended before pressing **s** to steer. Answering a retained worker decision resumes that work as Attended.

## Session forks and prompt loops

### Bring a side investigation back to a design branch

In an ordinary persistent lead, make a design decision about where retries belong and continue the design for one more turn. Open `/tree`, select the earlier assistant response that records the decision, and choose **No summary**. Ask the lead to run the failing retry test and record which assertion failed and what it observed.

Open `/tree` again, select the later response on the design branch, and choose **Summarize with custom prompt**. Enter “Summarize only who owns the failed behavior and which assertion supports that finding.” Pi attaches the summary to the design branch and includes it in the next model turn. Press **Ctrl+O** to expand the summary in the transcript. Open `/tree` to revisit the full investigation. Navigating the conversation leaves your working tree on disk as it is. Opening the picker pauses a running Studio prompt loop, and returning to the design branch leaves it paused.

Use `/tree` to keep related conversation branches in the same session. Use `/fork` when an alternative needs its own saved session.

### Fork a separate session

In an ordinary persistent Studio conversation, use Pi’s `/fork` picker to select the user message where a different continuation should begin. Pi opens a child session with the earlier history and puts the selected message in the editor for revision. The child shows its parent transcript and branch point above the editor. `/resume` returns to the original conversation; parent and child may have the same inherited display name, so inspect the session preview. The original’s later messages remain available. Forking creates no task claim, process, pane, or checkout writer.

The child starts without selected discovery, approved-plan authority, or loop authority. `/plan-draft DESCRIPTION` or a conversational draft request starts a separate child discovery. Explicitly choosing a saved discovery through `/discoveries` follows its existing approval rules. Navigating the child’s history before its isolation marker cannot restore an inherited parent selection. Managed task leads and interactive workers keep their existing session-navigation restrictions and cannot run prompt loops.

### Repeat a prompt in the current session

Configure one foreground loop for the currently open ordinary persistent conversation with `/loop configure SECONDS PROMPT`, then `/loop start`. For example, `/loop configure 30 Check the current progress and report any blockers` repeats that prompt every 30 seconds after the preceding turn settles. The first iteration also waits one cadence. The visible controls show the prompt, target session ID, cadence, state, settled count, and pending or uncertain iteration. `/loop status` inspects the complete definition and recovery state. Configuration requires a nonempty prompt and a positive cadence in whole milliseconds, expressed in seconds, up to 2147483 seconds.

Any terminal input while a loop is running pauses future dispatch before Pi handles that input. This includes typing, shortcuts, mouse input, and native selectors, including remapped keys. Inspect `/loop status` and use `/loop resume inspected` when ready. Busy inference, queued input, an unsent editor draft, and an open extension input dialog also prevent admission. There is no overlap or accumulated catch-up work. Closing a dialog or settling an ordinary turn does not recover missed intervals. `/loop stop` records the stopped state and prevents future iterations; an already dispatched turn may finish and is not aborted. Unknown delegated child work pauses the loop conservatively and fences its originating session, including after reload or branch navigation. Starting a separate ordinary session remains available. Model-issued tools retain the ordinary task, checkout, trust, and approval checks; the loop adds no model tool or approval bypass.

Session or branch navigation pauses the old loop. Forked sessions receive no parent loop, and returning to a session does not resume it. Closing, reloading, or interrupting the host restores the definition paused. An intent is saved before dispatch and its settlement afterward; a pending intent after interruption remains identified as uncertain. Continuing with a manual prompt does not resolve that earlier intent. Inspect the transcript and `/loop status`, then use `/loop resume inspected` to acknowledge that uncertainty and start a new iteration after the cadence. The previous intent is never replayed. This acknowledgement does not establish whether an external provider completed the interrupted request. A known live owner in another process cannot be silently replaced; stop and close that owner before taking over. No background loop runs while the conversation is closed or another session or branch is selected.

Run `bun acceptance/session-loop.ts --output /path/to/captures` for native Pi acceptance with disposable state and a deterministic loopback provider. It exercises fork and return, child discovery isolation, repeated provider execution, draft/dialog/busy/queued-input admission, stop during a turn, and crash restoration without replay.

## Discovery and approved work

[Morris](brand/morris.md) is Indie’s problem-first planning workflow. It investigates the repository, helps you settle open decisions, and drafts a specification and a plan together.

| Action | Command |
| --- | --- |
| Continue the selected discovery or start one if none is selected | `/morris` |
| Start a new discovery with a title | `/morris Fix the runtime handoff` |
| Choose a saved discovery in this project | `/discoveries` |
| Toggle the status panel | `/morris-status` |
| Return to direct coding and keep the saved discovery | `/morris-end` |

A new `/morris` discovery uses OpenSpec. Start with a title or run `/morris` with no discovery selected. To resume a saved discovery, choose it with `/discoveries` and run `/morris` without a title. Use `/morris --markdown [TITLE]` when you want to draft in private Markdown and review a Producer handoff.

Saved discoveries from earlier versions of Indie remain available. Studio keeps questions, answers, specification versions, and proposed breakdowns in private project state. Pi retains the conversation separately.

Morris asks one question at a time when a decision needs your judgment. Consequential questions use the full terminal viewport. The options share a row when space permits and wrap on narrow screens. The selected explanation and trade-offs use the full width below them. The question and context share a wrapped line. Answers use Markdown. Green ↑ marks a benefit, rose ↓ marks a cost, and amber ◇ marks a condition. Up to three arrows show the weight of each benefit or cost. A ★ marks the model’s recommended option. Focus it to read the model’s rationale in a Markdown callout alongside the trade-offs. Values wrap to fit. Use **j/k** to compare options, **Ctrl+U/Ctrl+D** to read past the visible area, and **l** to open the focused option and its evidence. When the specification, work breakdown, and configured runtime are ready, the daily lead offers one review to approve the specification and queue the work. Use `/spec-freeze` to approve the specification on its own. If a handoff still has gaps, the lead works through what it can and shows any remaining blocker. Use `/morris` to resume discovery. If worker placement changes during execution review, Studio updates the review and waits for confirmation again. Escape dismisses a review. Use `/spec-freeze` or `/plan-approve` to reopen it. During the dialogue it saves both a specification and a provisional breakdown. Each proposed bead describes a deliverable, its requirement links, its dependencies and how to verify it. An answer can split a bead, combine two of them, or change which one can start first. Open `/plan` to inspect the current breakdown at any point.

`/spec-freeze` becomes available once all applicable properties have current supporting evidence, the remaining properties have a reason for being inapplicable, and blocking questions and open decisions are resolved. `/spec-reopen` retains the previous specification and starts a new version before handoff. After handoff, `/morris TITLE` starts a separate discovery. Select the original discovery with `/discoveries` to track its approved work in `/tasks`.

During drafting, Morris can show a C4 diagram when the open question is who owns a record or which system crosses a boundary. When a decision turns on event order, such as a receiver acknowledging a webhook before a restart, Morris can render a short Mermaid sequence. The diagram appears in the conversation. Morris saves the question, records your answer, and uses it to update the requirement and its acceptance criteria. You can resume the decision without reopening the diagram. In the bundled Studio host, Claude sees `ShowDiagram` and `RenderMermaid`. Codex and other models see `show_diagram` and `render_mermaid`. An unpatched Pi host uses those canonical names for every model. Permission and result hooks registered for the canonical names apply to either spelling.

Invoking `/morris` opens the status panel, including when resuming a discovery after collapsing it. At **104 terminal columns or wider**, the panel sits to the right of the lead. It targets 40% of the terminal width, uses 36–72 columns and leaves at least 68 for the conversation. The conversation and editor wrap at the divider. The sidebar and dock show the active task list for local plans, Morris drafts and linked Beads work. During Morris discovery, **Specification** shows the open questions until the first task list is available. Use `/morris-status inspect` to compare the specification and plan at any time. Use `/morris-status` to toggle the sidebar or `/morris-status min` and `/morris-status max` to hide and show it explicitly.

**Local plans** show a checklist. The lead reports **◐ In progress**, **× Blocked** or **✓ Done** as it works. The percentage counts completed tasks, with equal weight for each task. When the current task falls below the preview, it takes the summary’s place. Open `/plan`, select a task and press **Space** to check it off or reopen it. Progress survives a restart. Editing a task resets its status and those of its dependents. To change the shortcut, set `toggleDone` under `[keybindings.plan]` and run `/reload`. Set it to `[]` to disable it. If a plan shortcut already uses Space, the default stays disabled.

In a narrower terminal, status moves above the editor. The dock takes up to three rows minimized or eight expanded. When workers are present, one extra row closes the worker border. The dock stays within a third of the terminal height. `/morris-status` toggles its size. Invoking `/morris` expands the narrow dock. Subsequent updates respect a manual collapse. An independently installed Pi host without Studio’s right-column layout uses the dock at all widths.

Morris starts with every universal property open and adds the properties for each selected domain. The first draft assesses the full set. When a message, answer or work breakdown change arrives, the panel shows the pending review once and keeps the saved assessments visible. Morris updates the properties whose evidence or conclusions changed. An informational question can leave every assessment intact. If a cited requirement or decision changes, Studio requires an updated assessment for each property that used it. When two leads share a discovery, a lead must see the latest correction before it can acknowledge it. Rose **○ Open** identifies missing evidence. Gold **◐ Partial** names what holds and the remaining gap. Green **● Satisfied** cites supporting evidence. Gray **− Not applicable** records why the property does not apply. The sidebar, inspector, and compact counts use the same colors. Opening an older draft surfaces any missing assessments as open gaps. A revised brief or reopened specification requires a fresh assessment. Lilac **↺ Recheck** keeps the previous evidence visible during that review. Satisfied properties fold together. Once there are tasks, the dependency graph gets the full panel and the inspector keeps the property evidence. On a shorter terminal, a count shows how many tasks remain and `/plan` opens the full graph.

The implementation column shows the proposed beads and their dependencies as the plan develops. For approved work, Studio periodically reads the linked beads from the recorded project and shows their actual states. The sidebar uses the same Git-style branches and joins as `/plan`. Each row uses its leading glyph for the current state, leaving the remaining width for the title. The graph keeps its order as tasks change state. Missing or unverifiable observations stay unknown. Requirement IDs connect tasks to the specification; the property count and the bead count measure different things. A closed bead is a Beads status, not a claim that the feature shipped.

Once Beads reports live status, **Beads** shows one cell per linked task in plan order. **●** means closed, **◐** in progress, and **○** open. Blocked and deferred tasks use empty cells in their respective status colors, and **?** means the task status is unknown. The strip wraps after ten cells or sooner in a narrow space. Up to three rows are shown, with `+N` for remaining beads. In the narrow dock, a pending worker question has priority.

**Workers** appears below the graph for in-progress beads with Studio assignments. It shows the task, role, execution stage, and pending operator question. Questions come first. If local execution evidence is missing, its row reads **Status unavailable**. In the narrow worker dock, the top border carries the worker counts and the first pending question appears inside the frame. The sidebar and dock only display status. Closing a workspace restores the prior status layout.

`/workers` opens an assignment browser in the command area, even with the sidebar collapsed. By default, use **j/k** or the arrows to choose an assignment. **Enter** opens its task inspector. **→** focuses the existing Pi pane when that attempt is interactive. If an assignment changes owners during refresh, choose a current row before acting. **Esc** closes the browser and restores the lead draft.

The lead shows each draft as a compact dependency graph. Read it from top to bottom. A fork shows tasks that share a prerequisite. A join shows where a task needs multiple predecessors. Open `/plan` to browse the full graph and see current task states. **j/k** selects a task. In the wide Morris workspace, its scope, dependencies, acceptance criteria, and verification appear beside the graph as you move. Linked requirements include their outcomes and acceptance criteria. The drawer calls them **Proposed requirements** until the specification is frozen. **Enter** focuses the details for scrolling, or opens them on a narrow terminal. **Esc** returns to the graph. To compare specification evidence with implementation progress, use `/morris-status inspect` and **Tab** between columns. Closing either inspector restores the previous layout.

![Morris work breakdown drawer with the selected task and proposed requirement outcome and acceptance criteria](assets/discovery-breakdown-100.png)

[View the proposed requirement in a 60-column terminal](assets/discovery-breakdown-60.png).

Use `/morris-status spec` to read the [full specification](assets/morris-specification-60.png). The `◉` mark identifies Morris, and the heading shows the specification version and whether it is a draft or frozen. In `/morris-status inspect`, **j/k** selects an entry, **Enter** opens evidence or toggles a group, and **?** shows available keys. Inspect a requirement to see its acceptance criteria and linked tasks, or a task to see its requirements, dependencies and review details.

The sidebar and expanded dock place each gap beside its evidence or next action. Properties with a shared next action or matching rationale share one explanation. The inspector keeps the individual assessments. The specification and freeze panels render Markdown with colored status glyphs. Wide panels put requirements and decisions side by side, and narrow panels stack the sections. During `/spec-freeze`, review the requirements and decisions in the summary and press **Tab** to open or close the property evidence.

Run `bun acceptance/plan-review.ts --output /path/to/captures` for the native approval review, including its graph, narrow layout, cancellation and approval gate.

Use `draft_plan` to create or intentionally replace a structured plan. Use `update_plan` to add, amend, move, or remove tasks by key in Indie discovery or a managed lead. Each batch uses the revision from the current plan snapshot and validates the resulting dependency graph before saving. The receipt reports the new revision and touched keys. When a task or prerequisite changes, Indie clears the affected local progress reports.

For structured Morris specifications, `draft_specification` saves the initial draft and accepts coverage-only reviews. Use `update_specification` to amend individual requirements and decisions by ID, record a successor to a settled decision, or resolve an answered blocking question. Supply reassessments for changed evidence. A frozen specification must be reopened before its contents can change. Markdown and OpenSpec discoveries continue to use their file-based authoring workflows.

Run `bun run test:morris-ui` for the native Pi terminal check with isolated state and loopback fixtures. Run `bun acceptance/conversation-plan.ts` to verify fresh conversational drafting and `/plan` inspection without execution. Both checks accept `--output /path/to/captures` to retain terminal-cell renderings, text, and raw ANSI. The conversational check captures a local plan from a native Pi PTY.

The work breakdown opens as a drawer above the lead input. It grows upward with its content and scrolls when it reaches the available height. The decision, specification, and execution handoff screens use the full viewport. Press **Alt+M** to hide the workspace and read the conversation or edit your unsent draft. Press **Alt+M** again to return to the same task, review section, or reading position. The workspace keeps pending answers and approvals open while hidden. Set `toggle` under `[keybindings.workspace]` and run `/reload` to remap the shortcut. Set `toggle = []` to disable hiding and reopening by keyboard. If an existing Studio binding already uses Alt+M in the lead or a Morris view, set a different shortcut under `[keybindings.workspace]`. **Esc** closes the current screen. Use `/morris-status spec` for the full specification, `/plan` for the breakdown, and `/plan-approve` for the handoff.

At the end of discovery, review the proposed graph with `/plan`. The first graph covers all current requirements, and each bead links to the requirement it serves. A follow-up graph must cover new or changed requirements. Morris records the delivery decision for the plan. It can record local integration for the whole plan, one PR per bead, or PRs from named beads. The approval review covers the whole pane and temporarily hides the lead editor. Its overview shows the dependency graph, the beads included in each PR, and the work that stays local. At narrow widths the graph and delivery sections stack. A PR-producing plan also records whether a person merges or the existing project merge policy applies. The decision cites the operator’s choice, the brief or an applicable repository rule. While the answer is open, task details show delivery as undecided. `/plan-delivery TASK_KEY local|pull-request` can adjust a draft proposal. Revising an agreed publication rule requires updating the delivery decision in Morris and reconciling the plan. `/plan-approve` shows the exact project, execution profile, task scopes, dependencies, hold intent, delivery obligations and checks. The colored action pills at the bottom show what **Enter** does on the current page. **Esc** cancels and returns to the lead. Only the final green action starts runtime preflight, creates the graph with its approved specification on the root bead, and authorizes eligible workers. After Beads confirms the approved handoff to Producer, the approving Studio conversation supervises the selected goal until it completes. Use `/goal` to inspect it. Start a separate discovery or use `/morris-end` to return to direct coding while Producer continues. Attendance still controls operator interaction. Outside Morris, request a local plan in conversation or with `/plan-draft DESCRIPTION`.

![Morris handoff with the dependency graph and the contents of both PRs](assets/socrates-handoff.png)

When approving a plan from an existing bead, the full-terminal review shows the dependency graph and task details side by side at 100 columns or wider. Narrower terminals stack them. Scroll to the end and press Enter to approve, or press Esc to return.

Start a plan summary with a short outcome on its own line. Leave a blank line before a list of constraints. Use **bold** for important labels and backticks for identifiers. Studio renders Markdown in the sidebar, the plan preview, `/plan` and approval. The first line names a new conversational plan. Keep task titles short and plain.

Each new proposed bead has a worker capability and a reasoning level. `standard` uses the profile's worker model. Configure optional `fast` and `advanced` models in the profile's `workerModels` table. The plan sidebar and task lists use the footer’s compact model label and reasoning bar (▁ through █). An empty bar position means reasoning is off. Open a task in `/plan` to see the full provider, model ID and reasoning level. The sidebar abbreviates long IDs so task titles have room to wrap. If a local draft has no configured model for its requested tier, the sidebar shows ✧ F, ✧ S or ✧ A for fast, standard or advanced. Drafts reflect the loaded profile. Approved tasks retain their recorded models when the profile changes. Ask the lead to revise the proposal to change an assignment. Existing tasks without an assignment use the configured worker defaults.

Use `/plan-approve` to review and authorize the plan. With Zellij integration enabled, Studio opens worker views in a separate detached `studio-runtime-*` session. Find `supervisor.workerSession` in `producer status` and attach with `zellij attach SESSION` from a shell outside Zellij. The worker panes and the dashboard's `v` view show the same Pi transcript, tool cards, and guidance editor. Press `a` to change attendance and `s` to steer the active worker in Attended mode. Closing a view leaves that worker running. Work stays queued if the terminal target is unavailable before launch. After handoff, follow the [queued bead amendment walkthrough](../RUNTIME.md#amend-a-queued-bead) when a worker reports changed evidence.

Interactive workers retain their original pane binding. If the tab disappears, a launch cannot be confirmed, the pane exits, or verification or review needs a correction, inspect the attempt in `/tasks` or `producer status`. Studio retains the claim and checkout evidence for reconciliation. Interactive attempts currently allow one implementation pass and local delivery.

Unattended execution is opt-in per configured project. Beads owns readiness: held tasks use its deferred status, and blocked tasks wait for prerequisites. Studio atomically claims eligible work, including existing ready tasks in enrolled projects, with no conversation-provenance filter. Each task needs bounded scope and acceptance criteria. An agreed verification command runs in isolation when provided; otherwise the independent reviewer must establish the criteria from the result. Missing authority or unresolved criteria park the assignment with retained evidence.

A background worker can ask an operator question. Select **Answer operator decision** in the task inspector. The inspector steps aside and a drawer opens directly above the lead chat entry, with the worker’s question and a multiline reply field. The drawer’s top border identifies the task and its bottom border shows the configured keys. The lead draft stays visible underneath. Submitting or canceling returns to the same task. The editor follows Pi’s submit, newline, and cancel bindings. By default **Ctrl+Enter** or **Ctrl+J** adds a line, **Enter** submits, and **Esc** cancels and returns to the task. From the CLI, `producer answer ATTEMPT_UUID REQUEST_UUID --text "ANSWER"` answers the exact request. The claim, checkout and overlapping-work fences remain retained while waiting, including across restart. Answering queues the same attempt and starts or resumes the configured scheduler, which may admit other ready work. Answers supply context within the accepted scope; the original verification and independent review still apply. Stale requests, changed ownership or scope, and live or uncertain writers require reconciliation first. Repeating the same recorded answer returns its receipt without another queue operation. For a retained interactive worker, switch the live attempt to Attended in the Producer dashboard before typing guidance into its original Pi pane.


Configure `[runtime]` and `[[runtime.projects]]` as shown in [config.example.toml](../config.example.toml), enable the native worktree integration, and configure the global profile’s lead, worker, and reviewer models through Pi. The pinned Beads HTTP service provides guarded task mutations and atomic claims; an explicitly configured native `bd` workspace supplies heartbeats and must match the HTTP project's identity and database. Approval preflights these authorities and verification isolation before creating tasks. An enabled runtime still requires project enrollment through an approved handoff.

```sh
producer start
producer status
producer stop
producer retry ATTEMPT_UUID
```

`start` requests a detached supervisor. `status` opens the [runtime dashboard](../RUNTIME.md#independent-ownership) in a terminal. Use `status --summary` for a compact snapshot or `status --json` for full receipts. `stop` stops admission while existing task hosts continue. A process restart reconciles the same claims, allocations, and launch receipts. Unknown launch outcomes keep their writer fences, and `retry` refuses a possibly live writer. Inspect `runtime.log` and the attempt's native host/session files under `${STUDIO_STATE_DIR:-~/.local/state/studio}` before resolving uncertain work. No automatic worktree removal discards these receipts.

PR tasks use Publisher when explicitly enabled. Automatic merging defaults off for each project. The lead's `studio_project_merge_policy` tool can inspect, enable, disable, or restore that project's default, with an audit reason. Both directions are supported. Workers cannot change policy. Independent exact-head review, assessed feedback, passing current-head checks, and Publisher's current-base merge gate remain required. For a Morris plan that reserves merge for a person, the ready attempt displays `producer approve-merge ATTEMPT --head SHA`. That approval applies to the displayed PR revision and Ready notice, even when automatic merging is disabled. Local-only tasks integrate into a retained project integration ref before guarded Beads completion; dependent tasks receive that accepted result. PR-required tasks keep dependents blocked until confirmed merge and acceptance.

## Working directory

Use `/cd /path/to/project` to change directories while continuing the current conversation. Relative paths, `~`, and paths containing spaces are supported; `/cd` alone opens your home directory. Conversation history, compaction summaries, the session tree and selected branch carry over, along with the model and thinking level. The same global profile applies in the destination; delegation is available when the current Pi model matches its lead model. Pi rebuilds its tools, project instructions, settings and resources for the destination, including its normal project trust checks. A directory-change message records the new location in the conversation. Pi saves the continuation under the destination with a link to the original session; the original file remains intact. Switching requires settled conversation and delegated work; managed Beads sessions stay in their assigned checkout. `/cd` is unavailable with `--no-session`, so switching never saves a deliberately private conversation.

## Optional integrations

Zellij, worktree manager, Publisher, and Beads are optional. With no Studio configuration, `studio` starts a daily-driver session and the extension supplies directory switching, idle compaction, search rendering, and archive browsing; the CLI can also inspect configuration and report integration status. Installation does not start or require these services.

Set `integrations.zellij.enabled`, `integrations.worktrees.enabled`, or `integrations.publisher.enabled` to opt in. Each accepts an `executable` name or absolute path. The Publisher integration uses `publisher` by default. Existing `integrations.octo` settings remain readable. If both keys are set, use `integrations.publisher`. The old bare `octo-manager` executable name resolves to `publisher`. For a custom coordinator, set `PUBLISHER_STATE` in Indie’s environment. Publication and the inbox use that same state directory. These integrations default to disabled and become available only when the configured executable is present. Configure Beads separately with `beadsService` or a read-only `beads` source. A configured service must be reachable to perform its operations. Missing or disabled integrations fail only the commands that need them, before task claims or checkout allocation.

| Capability | Integrations needed |
| --- | --- |
| Task inspection | Configured Beads source |
| Managed launch, focus, resume | Beads service, Zellij, worktree manager; launch/focus also need a live Zellij session |
| Explorer/Reviewer delegation | Global role configuration and enabled, installed worktree manager |
| Unattended workers | Enabled runtime, enrolled project, matching Beads HTTP/native CLI, worktree manager, role models, verification isolation |
| Publish, PR feedback, merge | Bound task/Beads workflow and enabled Publisher; runtime PR tasks use an independent controller |
| Finalize managed checkout | Bound task/Beads workflow, Publisher, worktree manager |

`indie doctor` and `/studio-status` report enabled, present, and available states. Doctor also checks the package resources needed by the CLI and native host. Doctor succeeds with no optional integrations configured; enabled integrations that are missing or configured Beads sources that fail verification make it fail. The full configuration example enables the managed workflow integrations; remove or disable the ones you do not use.

## On-demand architecture diagrams

The daily terminal lead defers the architecture diagram by default on supported adapters. The default `lead.tools.tool_search_routes = ["*"]` covers all eligible routes. Set it to `[]` to opt out, or list exact `provider/model` IDs to limit where discovery runs. GPT-style leads discover `show_diagram` with `search_architecture_tools`, and Claude-style leads discover `ShowDiagram` with `SearchArchitectureTools`. Both use Pi's native search with an architecture-only catalog. Everyday coding tools, Code Mode access, and planning and managed loadouts retain their regular behavior. Start or reload the lead after changing configuration.

The pilot supports the OpenAI Chat Completions, Responses and Codex Responses adapters. A discovered diagram stays loaded on that conversation branch. Explicit `--tools` selections, Pi `defaultTools`, tool exclusions, and independently registered search tools take precedence. [Matched benchmark](tool-visibility-trials.md#matched-benchmark)

## Active-loop compaction

For a model with a costly long-context tier, run `indie config --pi-compaction PROVIDER/MODEL` and merge the emitted `compaction.modelOverrides` entry into Pi's `settings.json`. The command reads Pi's configured model and defaults to 80% of the first higher input or cache price threshold, bounded by the model's context window. Use `--target-input-tokens TOKENS` to select a different threshold or to configure a model without tier metadata. The command prints JSON and writes no settings.

Keep Pi's native auto-compaction enabled. Pi uses the per-model reserve between assistant responses, including after a tool batch, and retains recent context in its compaction projection. The target is an estimate. A large tool result or summary request can still cross the pricing tier. Measure the cost of the summary and cache rebuild alongside the following requests.

## Idle compaction

Both idle policies and their indicators are on by default. The status line shows upcoming work and recent results for the conversation you are in. Longer updates appear just above it. After compaction, the estimate shows context tokens before and after. After trimming, it shows how many older reads were omitted and the estimated tokens saved. Results stay visible for one minute. These are context estimates, not provider billing measurements.

Compaction requires five settled idle minutes **and** at least 60% context-window usage. Configure `idleCompaction.idleMs` and `idleCompaction.minimumContextPercent`; set `enabled` to `false` to disable this extension's policy. Pi's normal near-limit compaction remains unchanged.

The timer resets on terminal activity, input, tool execution, and blocking dialogs. Unknown context usage, active execution, pending input, editor drafts, and dialogs prevent compaction. Attempt markers are native session entries outside model context, scoped to the active branch. One new stretch of conversation history gets one idle attempt; failures remain visible and can be retried manually with `/compact`. Native/manual compaction also satisfies the current history. Reload, tree navigation, and session replacement discard old timers.

Managed Explorer and Reviewer children suspend idle compaction while their work remains active or uncertain. If a third-party tool with a subagent/delegation name executes, idle compaction is conservatively suspended for that runtime because that tool supplies no verified active-child count. Tree navigation and manual/native compaction preserve this guard; session startup clears it. Reload after independently confirming its work is settled. This does not establish compatibility with arbitrary background-agent extensions.

Parked specialists make no model requests. Their countdown shows when compaction becomes eligible. On resume, Indie checks the elapsed time and current settings, considers eligible read omissions first and requests a summary only if the remaining context still reaches the threshold. Compaction can add latency to that turn. The configured limits apply independently to each specialist.

## Trim after prompt-cache expiry

The lead and each specialist track cache lifetime separately. When eligible reads would save enough context, `Trim eligible in` counts down to the estimated cache expiry. `Trim next turn` means the next eligible request can omit those reads. The timer itself sends no request. Studio rechecks eligibility when it builds the prompt. It requires at least 64,000 estimated tokens and 8,000 estimated tokens of savings. The full transcript stays in Pi. The lead can recover omitted text from its transcript. Specialists can repeat the original read against their pinned commit. The latest three user turns, instruction files and failed reads are protected. The projected prefix stays stable through tool calls and warm follow-ups.

Studio uses the lifetime Pi reports for the model and accounts for successful Pi cache warming. When Pi has no lifetime metadata, set a lifetime in milliseconds under `idleTrim.cacheTtlMsByRoute` with a quoted `provider/model` key. Unknown lifetimes and prompts rewritten before Pi accepts them bypass trim admission. Set `idleTrim.enabled = false` in Studio's [configuration](../config.example.toml) to opt out independently of idle compaction.

### Large shell results

In the daily terminal lead, successful direct shell results above 16 KiB reach the model as a preview with a recovery reference. The model can retrieve the exact text retained by Pi in pages after resuming the same branch. Shell errors, output already truncated by Pi, and nested Code Mode calls keep their normal results. The terminal and transcript retain their normal output. Set `compact_shell_results = false` under `[lead.tools]` and reload the lead to send full shell results to the model.

## Mantle cache diagnostics

Set `mantleCacheTrace.enabled = true` in Studio configuration and `cacheWarming` to `"off"` in Pi's `settings.json` for a controlled capture, then start the daily lead. Reproduce the tool follow-up and run `/mantle-cache-trace PATH` to save the last 16 observed Mantle Responses requests to a new local file. The trace reports cache-key equality, changes to request options, instructions or tool definitions, and how many input items share a prefix with the preceding request. It also records request timing, provider request IDs when available, and raw token counters. A `null` counter means usage did not supply a valid count. A zero means the provider sent zero.

The trace compares the payload seen by the Indie hook. It contains no prompt text, tool arguments, tool outputs, cache keys, or credentials. It is held in memory until exported and cleared on session or branch changes. Pi 1.8 uses the same callbacks for warming and foreground requests, so a warming decision stops the trace and sets `stoppedForCacheWarming` in the export. Restart the lead with warming off to capture further requests. Compare captures from the same model and region to investigate misses.

## Task inspection and global model settings

Set `beadsService.url` to the configured [Beads service](https://github.com/lanej/dotfiles/blob/master/docs/beads.md) and `beadsService.projectId` to the actual `project_id` from its `GET /v0/beads/context`. Replace the example UUID. If the service requires a bearer token, set `beadsService.tokenFile` to its absolute path. Each read and write carries the project identity. Existing configurations with only `beads.workspace`, `database` and `branch` retain native read-only browsing.

`/tasks` browses the native containment tree. `indie tasks ID --json` reads the current bead directly from the service and includes the most recent execution attempt recorded on this host. It works after the Pi session exits. A local attempt records the admitted brief, checkout, native session and verification evidence. Reading another host's task requires only its service connection.

Configure `profile.lead`, `profile.worker`, `profile.reviewer`, and `profile.explorer` in your global Studio config. Each role has its own `provider`, `model`, and `reasoning`. Optional `profile.memory` uses the same fields to select [background memory extraction](personal-memory.md) independently of the lead. You can use Bedrock Mantle (`bedrock-mantle`), the ChatGPT subscription (`openai-codex`), or mix providers across roles and optional worker models. Indie validates the configured lead model and reasoning when it applies the global lead defaults. Authenticate each provider in Pi. Studio stores no provider credentials. See [config.example.toml](../config.example.toml) or `indie config --example`.

**Upgrading:** Move the roles you want to keep from `[profiles.work.*]` and/or `[profiles.personal.*]` into `[profile.*]` (JSON: from `profiles` to `profile`), then remove the old `profiles` table and `profile` keys under `runtime.projects`. Stop the old scheduler before upgrading. Retained attempts keep their admitted models. Review a new handoff to reenroll each runtime project before it can claim new work. Reconcile pending or uncertain handoffs under their original settings before moving to the new configuration.

Run `indie config --pi-models --region YOUR_AWS_REGION` to generate the Bedrock Mantle provider. The region defaults to `AWS_REGION`, then `AWS_DEFAULT_REGION`; there is no fixed region. Studio matches Pi's bundled and cached Bedrock models with the [models.dev API declarations](https://models.dev/experimental/v2.0/api.json), the source used by [Pi's catalog generator](https://github.com/earendil-works/pi/blob/main/packages/ai/catalog/sources/models-dev.ts). Each Mantle model gets its declared Responses, Chat Completions or Messages transport and endpoint path through [Pi's per-model configuration](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/models.md). IDs, limits, pricing tiers and input/reasoning metadata come from Pi; transport compatibility uses the selected API's declarations. This covers catalog models across vendors without a model allowlist. The command downloads the API declarations; pass a saved catalog as `--pi-models /path/to/api.json` for offline generation. It does not refresh Pi's catalog.

Merge the emitted `providers.bedrock-mantle` entry into `${PI_CODING_AGENT_DIR:-~/.pi/agent}/models.json`, preserving other providers and any intentional overrides in that entry. It references the existing `AWS_BEARER_TOKEN_BEDROCK` environment variable and prints no credential values. It changes no settings. Select `/model bedrock-mantle/MODEL_ID`, or configure `bedrock-mantle` on the roles you want and run `/studio-profile` to apply the lead model. Native `amazon-bedrock` models and their inference-profile IDs remain available. Generated metadata does not establish model availability in the chosen region or compatibility with its effective [data-retention policy](https://docs.aws.amazon.com/bedrock/latest/userguide/data-retention.html); provider setup changes no account policy.

### Model-facing coding tools

In an ordinary coding session, Studio selects the core tool names and arguments from the model ID, including vendor-qualified IDs routed through Bedrock. Switching models updates the tools for the next request.

| Model | Coding tools |
| --- | --- |
| Claude | `Read(file_path, offset?, limit?)`, `Write(file_path, content)`, `Edit(file_path, old_string, new_string, reason, replace_all?)`, foreground `Bash(command, timeout?, output_mode?)`, and `Grep(pattern, path?, glob?, output_mode?)`. Grep returns matching filenames by default. Use `content` for matching lines or `count` for counts by file. Read numbers text lines. An edit must match exactly once unless `replace_all` is set. |
| GPT and Codex | Studio’s dedicated `rg(pattern, path?, glob?, context?, limit?)` for matching lines, `shell_command(command, workdir?, timeout_ms?, output_mode?)`, and `apply_patch` for file additions, changes, moves, and deletions. Pi sends the raw patch on transports that advertise grammar support. A JSON function carries the same text in `patch` on other transports, including the generated Bedrock Mantle profile. Pi’s bounded `read` also supports images. |
| Other models | The session’s configured Pi tools, including `grep` in the default coding session. |

Daily leads (`indie` or `indie lead`) offer Pi’s `codemode` by default. Code Mode describes scripting in its own tool definition. Enabling it leaves other tool descriptions intact and adds no scripting instructions to the system prompt. A model can still choose it or use it on request. With Pi’s default `codemode.mode` of `"on"`, direct search and edit tools stay available alongside it. To turn off Studio’s default for new leads, set this in `~/.config/studio/config.toml` (or the file selected by `STUDIO_CONFIG`).

```toml
[lead.tools]
codemode = false
```

Omitting the key is equivalent to `true`. Pi applies its user and project tool settings and then any CLI selection on top of Studio’s default. For one session, use `indie lead -- --tools +codemode` or `indie lead -- --tools -codemode`. A terminal resume or Studio activation preserves the original launch choice. Existing conversations can also restore their saved tool set.

Ordinary Studio sessions enable Pi’s native `grep` alongside the shell. Each model sees one name for that search operation. Use the dedicated tool for text searches and the shell for pipelines or unsupported ripgrep options. Searches use paths relative to the requested directory. To disable the native search and its model-specific names for one session, run `indie lead -- --tools -grep`. To make that preference persistent, add `"-grep"` to Pi’s `defaultTools` setting.

The dialects in `model-tools/dialects/` translate model-facing arguments and results. Both `Bash` and `shell_command` call `runShell` in `model-tools/operations.ts`, so their timeouts, output, and permissions go through the same Pi shell executor after translation. Claude `Edit` uses exact text replacement. Codex `apply_patch` uses a batch operation that preflights its hunks and runs through the same shell permission hook. The patch tool is available when local read, edit, write, and shell access are all active. Custom executors, restricted workers, and snapshot reviewers retain their configured tools. Studio-specific operations such as Morris planning and LSP navigation keep their own names across models.

Shell commands appear with a `$` prompt. Metadata sits at the right of the last command line when it fits and continues on the next row when it needs more room. Failed commands show their exit code there. A folded preview counts the output lines it hides. Commands and output wrap at the full pane width. Completed calls show `≈N tokens`, Pi’s estimate for the tool name, original arguments, and full result returned to the model. The provider reports billed usage per model response. Elapsed time appears when a command takes at least one second. On failures, it follows the exit code so both stay visible ahead of the counts in narrow panes.

File edits show the name the model called, including Claude `Edit` and Codex `apply_patch`. Both use the same renderer for numbered diffs, surrounding lines, and syntax highlighting. When available, the view adds the enclosing declaration, highlights individual token replacements, and displays diagnostics on the affected lines. A multi-file patch shows one `apply_patch` heading. Each file has a path, a brief reason for the change, and its own diff. A newly created file gets one `+` before its name and ordinary line numbers throughout. The transcript retains the diff and syntax context from execution, so later edits to the checkout do not change an earlier result.

### Diagnose terminal rendering

When a result has a broken wrap, missing color, or incorrect path, reproduce it in the lead at the affected terminal width and run `/debug`. Pi prints the path to `pi-debug.log` in its active agent directory. By default this is `~/.pi/agent`, or the directory selected by `PI_CODING_AGENT_DIR`. Copy or rename the log before running `/debug` again, since each capture overwrites that path.

In fullscreen mode, the rendered section can omit the transcript even while the message records include the result. Keep a screenshot from the affected mode. To capture the transcript rows, open `/settings`, set **TUI mode** to **regular**, and run `/debug` again.

For example, ask the lead to find `retry_owner` in `carrier.ts`. Find the `carrier.ts:1` match in **All rendered lines with visible widths**, then search for the same path and matching text in the `toolResult` record under **Agent messages (JSONL)**. Match the result's `toolCallId` to the originating search call if several searches returned the same path. The record shows what the search returned, and the numbered lines show what Pi rendered. A screenshot at the same width shows how the terminal displayed color and wrapping.

For a rendering issue, excerpt the affected rendered line, the corresponding tool-result text, and the terminal width. Include a cropped screenshot when the symptom is visual. Review those excerpts and the screenshot before sharing, since logs and captures can contain prompts, source, and command output.

## Run a bead locally

From the repository in a running Zellij session, use the full ID of a ready, unassigned bead. Supply the agreed verification command as separate arguments after `--`. For example, in a Bun project where `bun run test` covers the bead's acceptance criteria:

```sh
indie start "$BEAD_ID" -- bun run test
indie tasks "$BEAD_ID" --json
```

The first command validates the global lead and delegation models, claims the current brief in Beads, allocates a dedicated worktree and opens the interactive Pi lead through Zellij’s native socket. It leaves focus in the caller pane. Choose a different tab with `--tab-id`. Repeating the same command focuses the registered worker so you can type guidance into its existing session. If launch or ownership is uncertain, inspect its recorded attempt before recovering the checkout.

The lead starts in read-only planning mode. Use `/morris` to work through scope and evidence using the Morris discovery workflow. The lead saves consequential questions before opening a native Pi dialog. Escape leaves a question open, and `/morris` resumes it. A complete brief can go straight to specification review. Use `/spec-freeze` to review and freeze the specification before asking Pi for its implementation plan. Use `/plan` to inspect the task graph and `/plan-approve` to review its dependency waves and authorize implementation. The approval creates child beads and their containment and blocker edges in one revision-guarded batch. The graph and review patterns are adapted from [Smart Plan](https://github.com/jnardiello/pi-smart-plan/tree/3e51e33acd63a7743391e21598042438746aafa0). Use `/plan-refresh` to read a changed brief and reopen the specification. Use `/diff` to review working-tree changes inside Pi.

Use `j` and `k` to move through choices, `;` and a letter hint to jump, `l` to inspect details, and `h` to return. The Markdown explanation beside the list follows keyboard focus. Evidence can include a source file and line, a URL, or an observation such as command output. Source and URL references use OSC 8. A `▸` beside a choice indicates a longer explanation or evidence links. Press `Enter` to select the focused choice. Escape backs out of hints or details before it dismisses the question.

Run `indie resume "$BEAD_ID"` in Zellij after Pi exits. Studio revalidates the Beads claim and opens the original transcript in the same managed checkout.

Pi can call `task_submit_result`. An operator can also type `/task-submit SUMMARY` in the same pane. Studio runs the agreed command in that checkout and checks that its Git state held throughout verification. A lead saves passing evidence and retains the open Beads task while waiting for delivery. The legacy direct `start --worker` flow can record local verification and close the bead. Beads checks the accepted revision, owner and status together. Evidence includes the command, exit code, Git state and the last 8 KiB of verification output.

Supply a verifier only when it covers the full accepted criteria. Omit it when a human must decide. A failing check keeps the bead open and can be retried in the same session. Changed task scope or checkout contents require review. For a service that permits direct database or text writes outside the revisioned Beads interfaces, set `beadsService.reviewOnly` to `true`. Studio still runs the agreed command and retains the result for review.

`indie doctor` checks the configured task source. New local runs also require Pi, the native `worktree` manager, Zellij and the global model profile. Fleet dispatch and replacement after an uncertain launch are separate workflows.

<a id="deliver-through-octo"></a>
<a id="deliver-through-publisher"></a>

## Deliver through Publisher

The local Publisher service and CLI must support Pi tracking. Push the reviewed branch head to GitHub, verify its clean commit in the lead, then publish its reviewed PR draft.

```sh
studio publish "$BEAD_ID" --title "$TITLE" --body-file "$BODY" --base main
```

Reissue the same request to reconcile its stored publication receipt. Open `/publisher-inbox` in the lead to see the PR’s messages. Studio saves each applicable message before acknowledging receipt. Verification and Publisher receipts appear inline in the transcript without adding model context. Use Pi’s expand key (Ctrl+O by default) to fold or unfold their details. GitHub PRs, issues, commits and code links carry distinct glyphs. After addressing current feedback, commit, push, and reverify any fixes on the same branch. Record the owner’s assessment and request an exact-head merge from a current Ready notice.

```sh
studio ready "$BEAD_ID" --head "$SHA"
studio merge "$BEAD_ID" --head "$SHA" --notice "$NOTICE_ID"
```

After Publisher confirms the merge, exit the lead and settle its child beads. Run `studio archive "$BEAD_ID"` from a surviving checkout. The command retains the transcripts and a recovery manifest, confirms Beads closure, and asks the native manager to remove the eligible checkout. A retention decision leaves finalization pending. Repeating the command resumes it. The original branch and native transcripts are preserved.

## Shell completion

Completion is opt-in and works with a standalone Studio install. Enable it in the current shell, or add the corresponding line to your shell configuration:

```sh
# Bash
source <(indie completion bash)
# Zsh
# Initialize Zsh's completion system first if your configuration has not done so.
autoload -Uz compinit; compinit
source <(indie completion zsh)
# Fish
indie completion fish | source
```

You can also save `indie completion <bash|zsh|fish>` to a file and source it explicitly. Generation changes no shell configuration. Tab completes commands, nested runtime commands, command-specific options, help topics, and completion shell names. Suggestions come from the same Commander declarations used to parse the CLI. They are static and offline: completion reads no Studio configuration, credentials, task or attempt IDs, and contacts no Beads or Publisher service. Native Pi arguments after `--` remain under Pi's control.

Zsh output also supports autoloading: save `indie completion zsh` as `_studio` in a directory on `fpath` before running `compinit`. Dotfiles users can register it with `recomp add studio`. Both `completion` and `completions` generate the same scripts.

Run `bun test tests/cli-completion.test.ts` for offline candidate and metadata checks, and `bun acceptance/cli-completion.ts` for real Bash, Zsh, and Fish Tab acceptance, including Zsh's sourced and autoloaded modes. The native check requires those shells on `PATH` and uses disposable isolated shell state.

## Checks

Install `just` to use the checkout's task shortcuts. Run `just` to list them. `just install` and `just configure` invoke the same Bun scripts as `bun run install:local` and `bun run configure`.

```sh
just quality-tools
just check
bun run test:beads-native -- --bd /absolute/path/to/bd --dolt /absolute/path/to/dolt
```

`just quality-tools` installs the pinned quality dependencies from their Bun lockfile. `just check` runs `bun run check` followed by `bun run test:pi-native`. The strict profile covers compiler checks, typed ESLint, Biome, Prettier, workflow tests and dependency audit across all authored TypeScript. Native Pi acceptance exercises the configured package and bundled theme without a live provider. Generated declarations are checked by the strict compiler and regeneration. Use `just test`, `just typecheck`, or `just lint` for focused checks. `just format FILE.ts` takes explicit package-relative paths.

CI runs quality and unit checks with the declared Bun minimum and latest stable Bun on Linux, alongside the native document, Beads, and LSP integration checks. A focused macOS job verifies its sandbox and process cleanup, installation, and shared Bun runtime selection with the declared minimum. The standalone acceptance checks use the same environment runtime for the installed CLI and Pi host, reject missing or insufficient runtimes, and preserve the previous installation when validation fails. For an installation change, `just test-standalone --installation-only` runs export, runtime preflight, staged installation, rollback, and native host checks. The default command additionally reruns quality and unit checks from the exported source.

The package retains the canonical compiler and typed lint rules under `.typescript-quality/`. Studio uses 120-column Prettier formatting. Vendored source keeps its existing width. Typed lint permits truthiness checks for optional objects and requires explicit comparisons for nullable booleans, strings, and numbers. The compiler loads Bun's declarations and checks dependency declarations. Two pinned Bun patches resolve compatibility errors in Bun's and Gaxios's type definitions. Bundler resolution matches Pi's native TypeScript loader and the CLI's Bun runtime. The Biome profile retains the previous recommended lint rules alongside the canonical correctness rules; only its stylistic `useLiteralKeys` rule is disabled because strict `noPropertyAccessFromIndexSignature` requires bracket access. Runtime modes, events, session/message kinds, navigation keys, roles, reasoning levels, task states and relationships use enums. External data is validated before enum-specific decisions; custom provider IDs, task states and relationship types remain representable.

Run `bun acceptance/history.ts` for native prompt-history acceptance. It uses a disposable Pi directory and two loopback models to check cross-project recall after restart, fuzzy search, draft restoration, private sessions, model selection, and authored keybindings across reloads. Screenshots, actual terminal bytes, and state observations are retained under `.aot/history` by default; pass `--output PATH` to select another destination.

The native Beads probe uses a disposable service to race claims, edit the accepted fields using native Beads tools and verify that a stale closing PATCH is refused. The [interactive acceptance fixture](../acceptance/local-run.md) runs real Pi, Zellij, the worktree manager and Beads with a loopback model. It checks same-pane steering and refocus, tool-driven completion, failed verification, edited scope and independent inspection after Pi exits.

For a live run in your installed project rather than the isolated fixture, see [Run a live acceptance test](../RUNTIME.md#run-a-live-acceptance-test).

The capture shows the native worker and verified Beads result in an isolated Zellij session with the installed `dotfiles` theme, `tmux` layout, and `lane-status` bar. The trial used a deterministic loopback provider.


Run `bun acceptance/skill-rendering.ts --output /path/to/captures` to exercise file reads through a disposable native Pi session and loopback provider. The fixture covers Markdown documents, ranged YAML with a continuation notice, expansion and resize, raw model and transcript content, and native error and truncation diagnostics.

Run `bun acceptance/terminal.ts` to exercise discovery, task navigation and details, directory switching, and draft entry through actual Pi PTYs with controlled services. The task views check theme colors, title-first icons, collapsed identity and evidence, dependency links, and selection persistence at 80 and 60 columns. Pass `--discovery-only` for title entry, selection, Escape, and saved-answer resume at 100 and 60 columns. Captures reconstruct native PTY cells and go to the ignored `.aot/terminal` directory by default. PNG captures use Menlo on macOS and DejaVu Sans Mono on Linux.

## Delegation and archives

An interactive lead can run two specialists at once. The status line shows the active count beside the model, for example `✧ 2`. Each specialist has a name, a role and a conversation. The lead is encouraged to choose a name that describes the work, such as `retry_analyst`. You can also specify a name. For tools that allow an unnamed assignment, Indie falls back to the role and adds a number when needed, such as `reviewer` or `reviewer_2`. Use `/agents retry_analyst` to continue that conversation, including after reopening the same lead session. Names are case insensitive. A unique ID prefix of at least four characters also works.

Specialists use the same messages, tool output, Markdown editor and status line as the lead. Look for `↳ retry_analyst` in the status line to see who will receive your message. The count beside the model still covers all running specialists.

| In a specialist conversation | Default controls |
| --- | --- |
| Send a message or queue one while the specialist works | Enter |
| Add a line in the Markdown draft | Ctrl+Enter |
| Expand or collapse tool output | Ctrl+O |
| Switch specialists | Tab and Shift+Tab |
| Scroll the conversation | Page Up, Page Down or mouse wheel |
| Jump to the start or follow new output with an empty draft | Home and End |
| Return to the lead draft | Esc |

`/agents` opens a searchable picker when there is more than one specialist. It lists active and retained specialists on the current lead branch, including their names, states and assignments. Search by name, assignment, role, state, ID or revision. Use the arrow keys and Enter to switch, or Esc to return to the lead draft. With one specialist, the command opens it directly. To switch while drafting, bind `openAgents` under `[keybindings.lead]` and run `/reload`. Change the focused controls under `[keybindings.agents]`. You can cycle through recent specialists and open older ones by name. Each conversation keeps a separate draft while the lead stays open. Switching leaves active work running. Use `/agents stop retry_analyst` to cancel a turn. If it stops, Indie returns a queued message to the draft. Shutdown and branch navigation stop active work and discard unsent input.

Direct replies stay in the specialist conversation and do not start a lead turn. The specialist can use that history if the lead asks it for another report. The screen displays recent public messages and tool excerpts. The saved Pi conversation retains the full history. Resume checks the original lead, branch, model profile, session file and Stagehand checkout. The specialist keeps its original committed snapshot even when the lead moves to a newer commit. Start another specialist for a new revision or if the original checkout was pruned.

Delegation requires a persistent lead session, the configured global lead model and an enabled, installed worktree manager. Use `/studio-profile` to apply the profile if needed. Set `delegation.enabled = false` to opt out.

The lead sees the tools for its model family. A question mark marks an optional parameter.

| Lead | Start a specialist | List specialists | Contact a specialist |
| --- | --- | --- | --- |
| Codex | `spawn_agent(task_name, message, agent_type?)` | `list_agents(path_prefix?)` | `send_message(target, message)` while running. `followup_task(target, message)` while running or idle. |
| Claude Code | `Agent(description, prompt, name?, subagent_type?, run_in_background?)` | `ListAgents()` | `SendMessage(to, message, summary?)` while running or idle. |
| Other models | `spawn_agent(role, brief, name?)` | `list_agents(path_prefix?)` | `resume_agent(name, message)` when idle. |

The list tools return active and retained records belonging to the current lead branch, including the original assignment when available, state, pinned revision, last recorded time and saved-session availability. The Codex path prefix selects a task path such as `/root/retry_analyst`. A retained session with its checkout is a resume candidate; the normal profile and ownership checks still apply. The lead can look up existing specialists after restart or compaction without adding a changing roster to its system prompt.

Use a short descriptive `task_name` or `name`. The assignment defines the specialty. The type selects a configured read-only profile. Codex and Claude default to Explorer and accept `reviewer` for independent review. A message to a running specialist queues guidance for its next model request. An idle specialist resumes on the original snapshot. Changing the lead model with `/studio-profile` changes the available tools and preserves specialist history.

Interactive assignments return a receipt and deliver the report to the lead automatically. Set `delegation.background = false` for synchronous calls. Indie reads this setting on each assignment. An optional `wait` on a new or resumed turn overrides it. Claude also accepts `run_in_background`, which must agree with `wait` if both are supplied. Morris research and non-TUI calls always wait for the report.

Give an Explorer a self-contained question. Give a Reviewer the capability, intended base and available verification evidence so it can trace a representative case independently. Both receive a fresh context with read-only snapshot tools in an isolated checkout at the current commit. They cannot see the lead conversation or uncommitted files. During Morris discovery, use the Explorer profile with `purpose: "research"` and a factual question to get findings tied to the selected discovery and commit. Use the private Morris research workspace for writable experiments. Configure the provider and model catalog through Pi. Unload standalone subagent packages for managed sessions.

Studio loads the pinned tintinweb runner through a small adapter. The configuration command prepares that runner after the package install. Attempts, checkout receipts and child sessions are retained privately under `${XDG_STATE_HOME:-~/.local/state}/studio`. An uncertain attempt blocks further delegation and idle compaction for its lead session. Inspect its recorded manager owner and native session before recovery. Use the native manager to finish and prune eligible read-only checkouts after reviewing their retained state.

Run `/archives` to search and preview archived lead sessions alongside existing Session Snap archives. The default database is `~/.pi/agent/session-archive.db`. Set `archives.database` to an absolute alternate path when needed. The picker shows up to the latest 1,000 archived sessions and opens a local, bounded preview. It opens the database read-only and does not modify transcript history.

With Stagehand installed, run `bun run test:delegation-native` for the RPC path and `bun acceptance/delegation-ui.ts` for the interactive path. The terminal acceptance script also exercises archive search and preview at 60 and 80 columns.

## Standalone acceptance

Run `bun run test:standalone` to export into an isolated directory, install frozen dependencies, run strict checks, load native Pi, build and install the CLI, verify repeatable registration and activation reporting, and test failed-build recovery with Node, npm, Python, pip, and uv blocked. Add `--with-integrations` to include worktree-backed native delegation when that tool is installed. The full managed Zellij/Beads flow remains an independently runnable acceptance check; a controlled provider does not establish live provider or Publisher service behavior.

## Code intelligence

Language servers can execute project code; for example, [rust-analyzer runs build scripts and proc macros by default](https://rust-analyzer.github.io/book/security.html). Automatic edit diagnostics, explicit LSP queries, and semantic rename all require explicit project approval, in addition to Pi's native trust check. Recorded approvals in Pi's trust store are reused; its implicit trust for projects without Pi-specific resources is insufficient. An untrusted project keeps ordinary editing available without launching a language server. Record approval through Pi's normal trust flow, or run `/lsp-trust` and confirm language-server execution for this session. Session approval is cleared on reload, shutdown, or `/cd` replacement and does not change saved Pi trust. LSP configuration and model-issued tool calls cannot grant that approval.

LSP support is enabled by default and starts installed servers on demand only after project execution is approved: `gopls` for Go, `rust-analyzer` for Rust, and `typescript-language-server` for TypeScript and JavaScript. Servers need their normal project dependencies; TypeScript projects need an accessible TypeScript installation. Pi does not install servers. Set `enabled = false` under `[lsp]` in Studio configuration to disable this capability. `/studio-status` reports server state and failures; restart or reload Pi after correcting a failed server startup.

To run the TypeScript language server with Bun, install the version used by Studio's acceptance test into a dedicated directory and put its launcher on `PATH` before starting Studio. Add the final `export` to your shell configuration to keep the launcher available in new sessions.

```sh
lsp_dir="${XDG_DATA_HOME:-$HOME/.local/share}/studio/typescript-lsp"
mkdir -p "$lsp_dir/bin"
bun add --cwd "$lsp_dir" --exact --ignore-scripts typescript-language-server@4.3.3
cat > "$lsp_dir/bin/typescript-language-server" <<'EOF'
#!/bin/sh
exec bun "$(dirname "$0")/../node_modules/typescript-language-server/lib/cli.mjs" "$@"
EOF
chmod +x "$lsp_dir/bin/typescript-language-server"
export PATH="${XDG_DATA_HOME:-$HOME/.local/share}/studio/typescript-lsp/bin:$PATH"
```

`studio_lsp` provides definitions, references, implementations, hover/types, document/workspace symbols, and diagnostics when the selected server supports them. File paths select the project; tool positions and returned locations use one-based lines and UTF-16 columns. Text search remains available for discovery, configuration, strings, and unsupported languages. Protocol initialization does not guarantee that project indexing has finished.

Successful Pi edits and writes show readable error/warning diagnostics directly below their result in the conversation, with severity glyphs and source locations. By default, each diagnostic on a visible resulting line appears as an inlay. Inlays sit beside the code when space permits and wrap underneath it otherwise. Diagnostics with a known source range also undercurl the affected code. Messages for other lines appear below the diff. Set `display.inline_diagnostics = false` to move every message below the diff, where identical messages of the same severity share an entry.

Studio asks for a brief, user-facing reason for each edited file. Pi’s `edit` and Claude’s `Edit` take a `reason` argument covering all replacements in the file. Codex writes a `*** Reason: …` line immediately after each file header in `apply_patch`. The conversation shows that reason beside the filename. Older transcripts show the reasons they recorded.

Studio uses Tree-sitter to parse the file versions that Pi actually reads and writes. When a hunk is inside an off-screen function, method, or type that Studio recognizes, its declaration appears above the code. Studio loads a local grammar by filename, including for TypeScript/TSX, JavaScript/JSX, Go, Rust, Python, Ruby, Bash, C++, C#, Java, PHP, PowerShell, CSS, INI, and JSON. These parsers work with LSP disabled. Studio saves the labels and changed token ranges with the edit so older diffs still refer to the code that was edited. If syntax analysis is unavailable, an approved language server can still supply an enclosing declaration.

Edit diffs show additions or deletions alone in a single full-width column. When Tree-sitter identifies a single corresponding identifier or numeric literal on each changed line and the result fits, the surrounding code appears once, as in `retries: 2 → 4`. In Headland, the old token uses red text on dark rose and the new token uses green text on dark green. The arrow and surrounding code keep the normal tool background in the compact view. A change marker in the gutter uses a separate color from the line number, with a space between them. A change inside a comment, or an edit without saved syntax ranges, uses the full comparison.

More complex edits, or replacements with an inline diagnostic on the changed line, use labeled **Before** and **After** columns when both sides meet the configured minimum code width and every source line fits its column. Otherwise, the diff uses one full-width column so long statements stay intact whenever possible and unchanged context appears once. Lines that still need to wrap have a `↪` in the gutter; their source number appears only on the first display row. Diagnostic inlays can wrap independently while keeping subsequent paired source rows aligned. To change the minimum width, copy the `[display]` section from [config.example.toml](../config.example.toml) into your Studio `config.toml`, set `display.min_split_columns` to a positive integer, and reload Pi. The default is 40 when the file or setting is absent.

Changed rows retain syntax highlighting over a subtle background mixed from the active tool surface and its addition or removal color. Context, column dividers, and separate diagnostic rows retain the tool surface. Compact replacements still highlight only the changed tokens. Set `display.added_background` or `display.removed_background` to a quoted `#RRGGBB` color to override the respective changed-row background.

The collapsed diagnostics view shows up to two distinct messages; expanding the native tool output shows the remaining bounded results. Diagnostics that arrive later update the same edit result without taking focus or starting another assistant turn; no diagnostics command is needed. Late results are retained in hidden native session messages so the model and restored chat history receive them. Missing servers do not fail the edit. Pending results and diagnostics without a document version remain labeled; neither establishes a clean file. Shell edits are refreshed on subsequent LSP queries. Servers and document state belong to the active Pi runtime and project and are released on reload, shutdown, or a `/cd` session replacement. Read-only delegated snapshots do not load this extension.

`studio_lsp_rename` first returns unified diffs and a five-minute preview token, then applies that token after rechecking the original contents. Renames use Pi's normal write tools and permission hooks; managed Edd leads also require an approved implementation plan and current task revision. File resource operations, symbolic links, `.git` paths, edits outside the active directory, overlapping edits, more than 100 files, and diffs exceeding the preview limit are rejected. Application across files is not atomic: a blocked or failed write reports the applied paths and recovery token. Original/proposed file contents are retained in the native `studio:rename-recovery` session entry before writing; these survive restart only when the Pi session is persisted. Inspect them before recovering through normal editing tools.

Run `bun run test:lsp-native` with `typescript-language-server` on PATH to exercise native Pi edits, cross-file navigation, diagnostics, stale previews, blocked writes, rename, and compiler validation in a disposable project. This check uses a controlled assistant tool-call boundary without making a provider request. The ordinary package tests exercise protocol failures, cancellation, Unicode positions, and unsafe rename proposals with a controlled server.

### Display and shortcuts

Use `[display.theme]` to define a session theme. The base defaults to Headland (`sage-midnight`) and can name another file-backed Pi theme. Define RGB roles in `[display.theme.colors]`, named palette variables in `[display.theme.vars]`, and HTML export colors in `[display.theme.export]`. Headland uses variables for its footer backgrounds, frames, search paths, and syntax accents. When the table is absent, Studio uses Pi’s saved theme. Registration moves Pi from the former bundled `dotfiles` theme to Headland when it owns the old link. It preserves independently installed Pi themes. If a project or `[display.theme]` explicitly names the old bundled theme, update that selection to `sage-midnight`. `[display.mermaid]` selects a separate theme and canvas color for exported diagrams. It also accepts an `executable` name or absolute path and a `timeout_ms` between 1 and 120,000, with a default of 45,000.

Native PTY fixtures seed the terminal emulator with Headland. The emulator answers Pi’s terminal color queries and records the same defaults and ANSI colors in a neighboring `.theme.json` file. The [diagram fixture](assets/diagram-terminal-palette.png) shows a generated Pi theme with custom UI accents on the emulator’s Headland background. Replayed screens record their fixture profile as the palette source.

Set pane actions under `[keybindings]` using one key, aliases, or `[]` to disable optional actions. Focused inspectors, reviews, and the runtime dashboard require a dismissal key. `[keybindings.supervision]` controls the `/goal` view. `[keybindings.history]` controls history results and preview scrolling and panning while Pi retains editor and selector bindings. Use `[display.refresh]` to tune the task browser, runtime dashboard, runtime worker views, the `/goal` inspector, and Git footer refresh intervals in milliseconds. Pi applies theme and shortcut changes on `/reload`. Use it to restore the TOML theme after trying another theme in Pi’s picker. The standalone dashboard reads bindings and its refresh interval at launch. See the [TOML example](../config.example.toml).

## Native OpenSpec discovery

Start a native OpenSpec discovery with `/morris [TITLE]`. Inquiry can begin before the repository has OpenSpec files. Use `/openspec [CHANGE]` to select an existing repository-local change. The native plan uses OpenSpec’s task checklist and refreshes external edits in the sidebar. Use `/plan` to inspect the checklist and Space to toggle a located standard checkbox, or edit the native artifact directly. `/morris-status spec` inspects native artifacts.

When you request a refinement, Indie gives the model the native artifact paths, a revision, and any changes it observed since the previous turn on this session branch. The model uses ordinary file tools to read and edit the affected sections and follow references to related requirements, decisions, and tasks. It uses `openspec validate` after edits and reports inconsistencies that need a decision. The first turn after compaction starts with a fresh baseline and rereads current sections before reusing earlier text.

`/plan-approve` validates and reviews the selected native change, then requires explicit consent for **local** implementation. Checkbox completion is not approval, verification or permission to archive. A changed requirement, decision or task description requires another review. Existing Morris sessions retain their original state and approval path; resume them with `/morris`. This initial integration is repository-local and does not automatically select global or declared OpenSpec stores or dispatch native changes through Producer.

Install a compatible OpenSpec CLI on PATH (the conformance target is 2.4.1). Existing non-OpenSpec sessions do not require it. With OpenSpec 2.4.1 installed, run `STUDIO_OPENSPEC_NATIVE=1 bun test tests/openspec.test.ts` from Indie to exercise the real native CLI. Run `bun acceptance/openspec-review.ts` to exercise inspection, cancellation, and revision checks through the Indie terminal, or `bun acceptance/openspec-refinement.ts` to compare scoped and full-artifact refinement.
