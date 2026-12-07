# Studio

When writing or updating a pull request description, follow the [PR template](.github/pull_request_template.md), including its screenshot guidance for UI changes.

Expose new operator-facing feature toggles and tool defaults in Studio's `config.toml`. Define the typed setting and its default in `config.ts`, and show it in both `config.example.toml` and `studio config --example`. Document its scope, when it takes effect, and how explicit overrides interact with it. Test the omitted key and a non-default value through the command that consumes the setting.

Use an environment-provided Bun satisfying `package.json`'s `engines.bun` minimum for dependency installation, commands, checks, and managed Pi hosts. Do not bundle or privately install a runtime. Preserve the strict TypeScript profile; run `bun run check` and the native acceptance check affected by a change. Node-compatible imports do not require the Node executable.

Keep the package usable outside dotfiles. Read `EXTRACTION.md` before updating vendored clients, guidance, theme resources, or generated bindings. Preserve upstream license notices. External Beads, Zellij, worktree manager, and Octo integrations are optional and remain separate authorities. Gate their effects on explicit configuration and availability; keep core commands usable without them.

Keep persistent status surfaces passive. Default to the command area for Studio browsers, inspectors, and decisions. Reserve floating shells for ad hoc commands. Open the worker’s question and reply field in a drawer immediately above the lead editor. While answering, preserve the lead draft and return focus to the same task on dismissal. Expose pane actions as slash commands. Global pane shortcuts are opt-in through Studio configuration. Drive focused pane controls and their hints from the same keybindings. Preserve the lead draft and sidebar or dock layout when a pane opens and closes.

The pre-extraction application has no database contents to migrate. Persist new attempts and recovery state during normal operation. Preserve user settings, credentials, active sessions, retained transcripts, and uncertain execution attempts. Installation and successful checks do not establish that a running session loaded the new version. Keep Markdown paragraphs on one source line.

## Architecture

Apply the [ecosystem component boundary rule](docs/architecture.md#ecosystem-component-boundaries) when adding or changing an integration between Studio-family programs. Each program must build, install, and run its own features independently. Send local cross-program requests and events through the owning program’s versioned ConnectRPC API over a private Unix-domain socket. Verify the standalone and connected behaviors through the installed entrypoints.

Studio is the interactive Pi harness. Keep ordinary sessions and local planning usable without Producer. The current managed handoff checks the installed Producer executable before publishing an approved graph. Its replacement is tracked in [Producer #2](https://github.com/lanej/producer/issues/2).

Read the [source layout](docs/source-layout.md) and [Studio architecture guide](docs/architecture.md) before adding or moving source. Keep feature modules in their owning directory; reserve the root for the documented package boundaries and host entrypoints. Put Pi command, tool and event wiring in the receiving role's `extensions/` directory and compose it explicitly for that host. Within Studio, keep plan, handoff and target contracts importable from their owning capabilities by both callers and stores. Supply observed facts to decision functions and reuse their results for enforcement and operator explanations. Evaluate atomic guards at the authoritative state boundary. Bind the task panel through its `PanelSource` and route actions through existing execution guards. Put Studio-owned terminal components shared across capabilities in `components/`; keep capability-specific views with their owners. Use shared Pi components and semantic theme roles for reusable terminal presentation. When a boundary changes, update the guide and exercise its normal entrypoint.
