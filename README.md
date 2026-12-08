# Studio

Studio is a collection of independently installable tools for planning, running, and publishing software changes.

| Project | Role |
| --- | --- |
| [Indie](indie/) | Pi-based planning, approvals, and the lead conversation |
| [Producer](producer/) | Managed task execution and verification |
| [Publisher](publisher/) | Pull request publication, review, and status tracking |
| [Copydesk](copydesk/) | Document editing in Neovim |
| [Stagehand](stagehand/) | Worktree allocation, protection, and cleanup |

Build and install individual tools from their project directories. For the existing Studio application installer, run `bun scripts/lifecycle.mjs build` from the repository root. This installs Indie and preserves the `studio` entry point.

Use a checkout of a `studio-vMAJOR.MINOR.PATCH` tag to install a coordinated release. The release contains a source archive and a manifest that records the tagged commit, component versions, and archive digest.

See [collection cutover](migration/) for rehearsal and issue migration.
