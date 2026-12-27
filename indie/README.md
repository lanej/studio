# Indie

![Indie: the lavender four-pointed star and wordmark on Headland](docs/brand/indie-lockup-midnight.svg)

**A workshop for coding agents.**

Investigate a codebase, shape a plan, and make changes with an agent in your terminal. Indie keeps the conversation, the decisions, and the work in view—from a quick fix in your current checkout to a set of tasks running in separate worktrees.

**[Install](#install)** · [See Indie at work](#see-indie-at-work) · [Read the guide](docs/guide.md) · [The story behind Studio](https://lanej.io/writing/studio/)

<picture>
  <source media="(max-width: 600px)" srcset="docs/assets/studio-overview-mobile.svg">
  <img src="docs/assets/studio-overview.svg" alt="Decide and approve in Indie, run and verify with Producer, and publish and follow up through Publisher." width="100%">
</picture>

- **Start with a conversation.** Read code, make an edit, run a command, and verify the result in any checkout.
- **Give larger work a shape.** Develop a specification, see its open questions, and inspect the task dependencies before dispatch.
- **Stay involved as agents work.** Follow progress, answer a worker’s question, and review the evidence behind a completed change.

## Install

Indie runs on **macOS and Linux**. You need **Git and Bun 1.4.5 or newer** on your `PATH`. The [package manifest](package.json) records the current Bun minimum. Indie includes its pinned [Pi coding-agent host](https://github.com/earendil-works/pi/tree/v1.8.0/packages/coding-agent).

```sh
git clone https://github.com/lanej/studio.git ~/src/studio
cd ~/src/studio/indie
bun run install:local
```

The installer retires a recognized Studio launcher and registers Indie with Pi. Existing settings and session state stay in their current locations. The installer creates `${XDG_CONFIG_HOME:-~/.config}/studio/config.toml` from the [example configuration](config.example.toml) when neither Studio config file exists. It preserves existing TOML and JSON files and skips creation when `STUDIO_CONFIG` selects a file.

Then open a project:

```sh
export PATH="$HOME/.local/bin:$PATH"
cd /path/to/your/project
indie
```

Add the `PATH` line to your shell configuration if `~/.local/bin` is not already there. In Indie, use `/login` to connect a supported provider and `/model` to choose a model. Existing Pi credentials and settings are preserved.

Try a first prompt:

> Help me understand this project. Where does a request enter, and how does it reach the database?

Ordinary coding works without Producer, Beads, Zellij, or the worktree manager. For managed task execution, install [Producer](../producer/) and configure the [runtime integrations](RUNTIME.md#independent-ownership).

[Headland](https://lanej.io/headland/) (formerly Sage Midnight) is Indie’s bundled theme. Its native identifier remains `sage-midnight`. On upgrade, Indie migrates the retired bundled `dotfiles` theme and preserves independently installed Pi themes.

Already using [dotfiles](https://github.com/lanej/dotfiles)? Run `make studio-install` there. See the [installation guide](docs/guide.md#install) for configuration, alternate paths, and updates.

## See Indie at work

### Make decisions in context

Run `/morris` to start [Morris](docs/brand/morris.md), Indie’s integration of the [Socrates](https://github.com/lanej/socrates) specification method. Morris investigates the codebase and asks you about decisions that need your judgment. Open questions and the proposed task graph stay beside the conversation. Use `/plan` to inspect the breakdown.

<a href="docs/assets/studio-specification.png">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/studio-specification-mobile.webp">
    <img src="docs/assets/studio-specification.png" alt="Studio conversation beside specification gaps and a four-task dependency graph; scope, verification, risk, and consistency remain visible while the plan develops." width="100%">
  </picture>
</a>

*The specification and implementation stay visible together. A native terminal capture in Headland; on phones, the image focuses on the sidebar. Select it for the full view.*

### Review the work before it runs

See what depends on what, how each task will be checked, and which changes will become pull requests. With managed execution configured, `/plan-approve` lets you review the specification, task scopes, and delivery choices before authorizing the work.

<a href="docs/assets/studio-plan.png">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/studio-plan-mobile.webp">
    <img src="docs/assets/studio-plan.png" alt="Studio plan approval showing an event-export dependency graph, notes held for local work, and two proposed pull requests sharing an event schema." width="100%">
  </picture>
</a>

*One review connects the task graph to the proposed deliveries. This representative fixture shows local work alongside two pull requests.*

### Attended or unattended

Choose how closely you want to follow a task. [Producer](RUNTIME.md) runs approved work in isolated worktrees and keeps its transcript, verification, and review evidence available.

**Attended: work alongside the agent.** Mark yourself available for questions and guidance. Follow the live transcript, expand tool output, and steer the implementation as it runs.

[![Attended Studio worker with Runtime Status on the left and a live guidance editor on the right](docs/assets/runtime-worker-guidance.png)](docs/assets/runtime-worker-guidance.png)

*Send guidance to a running worker while keeping the rest of the work in view.*

**Unattended: let work continue without interaction.** A consequential decision pauses the affected work and leaves a blocker for you to review when you return.

[![Unattended Studio task in independent review, with expanded tool output and previously accepted guidance still visible](docs/assets/runtime-worker-review.png)](docs/assets/runtime-worker-review.png)

*Follow the result into independent review, with the transcript and prior guidance still available. Both screenshots are native Headland captures from a controlled fixture.*

In the Studio conversation, use `/attendance unattended TASK` to run a task in the current session, and `/attendance attended` to take part again. For delegated work, open `producer status`, select an attempt, and press **v**. Press **a** to change attendance, then **s** to send guidance in Attended mode. Delegated work starts Unattended.

[Set up managed execution](RUNTIME.md) · [Inspect tasks and workers](docs/guide.md#discovery-and-approved-work)

## Bring your tools with you

Start with the terminal conversation and add the capabilities you need. These integrations have their own setup; the [example configuration](config.example.toml) and linked guides describe the requirements.

| When you want to… | Add… |
| --- | --- |
| Run a dependency graph in separate checkouts | [Beads](https://github.com/steveyegge/beads) for tasks and the [Stagehand](../stagehand/README.md) for isolated workspaces. [Runtime setup](RUNTIME.md) |
| Edit a specification or plan in Neovim | [Copydesk](https://github.com/lanej/copydesk), with Neovim and a compatible Zellij build. Save edits or send feedback from selected lines. [Editor setup](docs/neovim-documents.md) |
| Publish changes and follow GitHub review | [Publisher](https://github.com/lanej/publisher). Bring PR feedback back to the owning work. [Delivery guide](docs/guide.md#deliver-through-publisher) |
| Navigate symbols and see diagnostics beside edits | Installed language servers for Go, Rust, or TypeScript/JavaScript, with project execution approval. [Code intelligence](docs/guide.md#code-intelligence) |

Studio can also show architecture through its C4 inspector and export editable Mermaid diagrams when Mermaid CLI is installed. The [guide](docs/guide.md#install) covers diagrams, inline images, and terminal controls.

## Explore further

| Guide | What you’ll find |
| --- | --- |
| [Studio guide](docs/guide.md) | Everyday commands, configuration, models, planning, themes, and task inspection |
| [Runtime](RUNTIME.md) | Approval, execution, verification, review, delivery, and recovery |
| [Neovim documents](docs/neovim-documents.md) | Editing specifications and plans, selection feedback, and handling concurrent edits |
| [Architecture](docs/architecture.md) | Workflow ownership, effect boundaries, and host composition |
| [Source layout](docs/source-layout.md) | Directory purposes, dependency rules, and where code belongs |
| [Development checks](docs/guide.md#checks) | Quality checks and native acceptance workflows |
| [Updates and activation](ACTIVATION.md) | Single installation and restoring running sessions |

<a id="run-a-bead-locally"></a>

Working with an existing Beads task? [Run a bead locally](docs/guide.md#run-a-bead-locally). The full command and operator reference now lives in the [Studio guide](docs/guide.md).
