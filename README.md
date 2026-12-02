# Studio

**A workshop for coding agents.**

Investigate a codebase, shape a plan, and make changes with an agent in your terminal. Studio keeps the conversation, the decisions, and the work in view—from a quick fix in your current checkout to a set of tasks running in separate worktrees.

**[Install](#install)** · [See Studio at work](#see-studio-at-work) · [Read the guide](docs/guide.md) · [The story behind Studio](https://lanej.io/writing/studio/)

<picture>
  <source media="(max-width: 600px)" srcset="docs/assets/studio-overview-mobile.svg">
  <img src="docs/assets/studio-overview.svg" alt="The Studio workflow: decide and approve in Studio, run and verify with its Producer runtime, and publish and follow up through the optional Publisher integration." width="100%">
</picture>

- **Start with a conversation.** Read code, make an edit, run a command, and verify the result in any checkout.
- **Give larger work a shape.** Develop a specification, see its open questions, and inspect the task dependencies before dispatch.
- **Stay involved as agents work.** Follow progress, answer a worker’s question, and review the evidence behind a completed change.

## Install

Studio runs on **macOS and Linux**. You need **Git, Python 3, and Bun 1.4.5 or newer** on your `PATH`. The [package manifest](package.json) records the current Bun minimum. Studio includes its pinned [Pi coding-agent host](https://github.com/earendil-works/pi/tree/v1.7.0/packages/coding-agent).

```sh
git clone https://github.com/lanej/studio.git ~/src/studio
cd ~/src/studio
bun install --frozen-lockfile --ignore-scripts
bun run install:local
```

Then open a project:

```sh
export PATH="$HOME/.local/bin:$PATH"
cd /path/to/your/project
studio
```

Add the `PATH` line to your shell configuration if `~/.local/bin` is not already there. In Studio, use `/login` to connect a supported provider and `/model` to choose a model. Existing Pi credentials and settings are preserved.

Try a first prompt:

> Help me understand this project. Where does a request enter, and how does it reach the database?

Ordinary coding works without Beads, Zellij, or the worktree manager. Add those integrations when you want managed task execution or companion panes.

**Match the screenshots:** choose `sage-midnight` in `/settings`. [Sage Midnight](https://lanej.io/sage-midnight/) is bundled; a fresh standalone install starts with the `dotfiles` theme, and upgrades preserve your existing selection.

Already using [dotfiles](https://github.com/lanej/dotfiles)? Run `make studio-install` there. See the [installation guide](docs/guide.md#install) for configuration, alternate paths, and updates.

## See Studio at work

### Make decisions in context

Use `/socrates` to work through a larger change. It develops a specification with you, asks about decisions that need your judgment, and keeps open questions and the proposed task graph beside the conversation. `/plan` opens the breakdown for closer inspection.

<a href="docs/assets/studio-specification.png">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/studio-specification-mobile.webp">
    <img src="docs/assets/studio-specification.png" alt="Studio conversation beside specification gaps and a four-task dependency graph; scope, verification, risk, and consistency remain visible while the plan develops." width="100%">
  </picture>
</a>

*The specification and implementation stay visible together. A native terminal capture in Sage Midnight; on phones, the image focuses on the sidebar. Select it for the full view.*

### Review the work before it runs

See what depends on what, how each task will be checked, and which changes will become pull requests. With managed execution configured, `/plan-approve` lets you review the specification, task scopes, and delivery choices before authorizing the work.

<a href="docs/assets/studio-plan.png">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/studio-plan-mobile.webp">
    <img src="docs/assets/studio-plan.png" alt="Studio plan approval showing an event-export dependency graph, notes held for local work, and two proposed pull requests sharing an event schema." width="100%">
  </picture>
</a>

*One review connects the task graph to the proposed deliveries. This representative fixture shows local work alongside two pull requests.*

### Keep working while tasks run

Producer, Studio’s execution runtime, runs approved tasks in isolated worktrees and retains verification and review evidence. Open `/tasks` to inspect the work, `/workers` to find an assignment, or `studio runtime status` in another terminal to follow execution and steer a live worker.

[See a live worker under review](docs/assets/runtime-worker-review.png) · [Set up managed execution](RUNTIME.md)

## Bring your tools with you

Start with the terminal conversation and add the capabilities you need. These integrations have their own setup; the [example configuration](config.example.toml) and linked guides describe the requirements.

| When you want to… | Add… |
| --- | --- |
| Run a dependency graph in separate checkouts | [Beads](https://github.com/steveyegge/beads) for tasks and the [worktree manager](https://github.com/lanej/worktree-manager) for isolated workspaces. [Runtime setup](RUNTIME.md) |
| Edit a specification or plan in Neovim | [Copydesk](https://github.com/lanej/copydesk), with Neovim and a compatible Zellij build. Save edits or send feedback from selected lines. [Editor setup](docs/neovim-documents.md) |
| Publish changes and follow GitHub review | [Publisher / Octo Manager](https://github.com/lanej/octo-manager). Bring PR feedback back to the owning work. [Delivery guide](docs/guide.md#deliver-through-octo) |
| Navigate symbols and see diagnostics beside edits | Installed language servers for Go, Rust, or TypeScript/JavaScript, with project execution approval. [Code intelligence](docs/guide.md#code-intelligence) |

Studio can also show architecture through its C4 inspector and export editable Mermaid diagrams when Mermaid CLI is installed. The [guide](docs/guide.md#install) covers diagrams, inline images, and terminal controls.

## Explore further

| Guide | What you’ll find |
| --- | --- |
| [Studio guide](docs/guide.md) | Everyday commands, configuration, models, planning, themes, and task inspection |
| [Runtime](RUNTIME.md) | Approval, execution, verification, review, delivery, and recovery |
| [Neovim documents](docs/neovim-documents.md) | Editing specifications and plans, selection feedback, and handling concurrent edits |
| [Architecture](docs/architecture.md) | Capability ownership, extension boundaries, and where code belongs |
| [Development checks](docs/guide.md#checks) | Quality checks and native acceptance workflows |
| [Updates and activation](ACTIVATION.md) | Versioned releases and restoring running sessions |

<a id="run-a-bead-locally"></a>

Working with an existing Beads task? [Run a bead locally](docs/guide.md#run-a-bead-locally). The full command and operator reference now lives in the [Studio guide](docs/guide.md).
