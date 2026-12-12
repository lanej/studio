# Collection architecture

Studio ships one collection with independently usable component commands and installs. Use TypeScript on Bun for new application code. Extend an existing component in its established stack. Introduce another language or runtime only when a concrete host, distribution, or interoperability requirement justifies the additional build, test, and release work.

| Component | Stack | Boundary to preserve |
| --- | --- | --- |
| [Indie](../indie/README.md) | TypeScript, Bun, Pi | Owns the interactive session and planning. Everyday use works without Producer. |
| [Producer](../producer/README.md#execution-control-socket) | TypeScript, Bun, Pi | Owns managed execution and Studio’s Beads access. Indie submits approved work and inspects tasks over Producer’s private Unix socket. The control API runs independently of the scheduler. |
| [Publisher](../publisher/docs/architecture.md) | TypeScript, Bun, OpenTUI | Owns PR publication and delivery. Its generated Connect API keeps clients independent of coordinator internals. |
| [Copydesk](../copydesk/docs/architecture.md) | TypeScript and Bun for the embedded runtime, Lua for Neovim | The versioned editor protocol connects the two hosts. Indie owns planning state and commits document changes. |
| [Stagehand](../stagehand/README.md) | Go | Owns worktree allocation, protection, and cleanup. Consumers use its CLI and JSON output. Published binaries run without Go or Bun. |
| [OneSheet](../one-sheet/README.md) | Rust | Owns static change evidence and diagram rendering behind its optional CLI. Agents supply the explanation and Publisher owns publication. |

When changing a component boundary, keep policy and authoritative state with the component that owns them. Use its existing CLI, API, or host contract and exercise the affected component checks and the caller's integration path. When proposing a new runtime, record which requirement it satisfies and how the component will build, install, and release independently.

The source-checkout installer uses Go to build Stagehand. Collection releases already publish checksum-verified Stagehand binaries. If the install prerequisite becomes a problem, prefer using those artifacts for release installs before considering a port. [Collection releases](../README.md#releases)
