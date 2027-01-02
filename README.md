<h1><a href="indie/docs/brand/studio-brand-sheet.png"><img src="indie/docs/brand/studio-lockup-midnight.svg" alt="Studio brand sheet" width="420"></a></h1>

Studio is a suite of tools for building software with coding agents. Start with a conversation in Indie, turn larger changes into an approved plan, and follow the work through execution and pull request review. The tools share one repository and release, and each has its own setup guide.

[Documentation](https://lanej.io/studio/) · [Install](#install-the-collection) · [Indie](#indie) · [Producer](#producer) · [Publisher](#publisher) · [Copydesk](#copydesk) · [Stagehand](#stagehand) · [OneSheet](#onesheet) · [Brand sheets](docs/branding.md)

## Install the collection

On macOS or Linux, install Git, Just, Bun 1.4.5 or newer, Go, and the GitHub CLI. Publisher also needs the native build dependencies in its [installation guide](publisher/README.md#run). The [Stagehand Go module](stagehand/go.mod) records the toolchain version.

```sh
git clone https://github.com/lanej/studio.git ~/src/studio
cd ~/src/studio
just install
```

The installer sets up Indie with its bundled Copydesk runtime, links the `producer` command to this checkout, installs Publisher and its service definition, and builds Stagehand's `worktree` command. Add `~/.local/bin` to your `PATH` and keep the checkout at that path to run Producer. Use the [Publisher service guide](publisher/docs/local-install.md) to start Publisher. Enable the [Neovim companion](indie/docs/neovim-documents.md#enable-the-companion) to use Copydesk from Indie.

Use `just install` for a fresh install. If you already run Publisher, follow its [service upgrade guidance](publisher/docs/local-install.md). If you use the [dotfiles workstation configuration](https://github.com/lanej/dotfiles), `project-update update studio` manages the whole collection.

## Indie

<a href="indie/docs/brand/studio-brand-sheet.png"><img src="indie/docs/brand/studio-mark-midnight.svg" alt="Studio brand sheet" align="right" width="48" height="48"></a>

Indie is Studio’s terminal app for working with Pi. It can explore a codebase and make local changes on its own. For larger changes, use [Morris](indie/docs/guide.md#discovery-and-approved-work) in Indie to develop a specification and review a plan.

[![Plan approval in Indie, with a task dependency graph and proposed pull requests](indie/docs/assets/studio-plan.png)](indie/docs/assets/studio-plan.png)

### Start with Indie

Installation requires Git and Bun 1.4.5 or newer on macOS or Linux.

```sh
git clone https://github.com/lanej/studio.git ~/src/studio
cd ~/src/studio/indie
bun run install:local
```

Add `~/.local/bin` to your `PATH` if needed, then run `indie` from the project you want to work on. If you’re upgrading from the former Studio app, the installer retires the recognized `studio` launcher and keeps existing settings and session data in place. See the [Indie guide](indie/docs/guide.md) for configuration and [Indie at work](indie/README.md#see-indie-at-work) for examples.

## Producer

<a href="producer/docs/brand/producer-brand-sheet.png"><img src="producer/docs/brand/producer-mark.svg" alt="Producer brand sheet" align="right" width="48" height="48"></a>

Producer schedules approved tasks, supervises workers and reviewers, and records verification evidence. Open `producer status` to follow a run or guide an attended worker.

[![Runtime Status showing two active workers beside a live worker guidance editor](indie/docs/assets/runtime-worker-guidance.png)](indie/docs/assets/runtime-worker-guidance.png)

[Producer guide](producer/README.md) · [Configure Indie for managed work](indie/RUNTIME.md#independent-ownership)

## Publisher

<a href="publisher/docs/brand/publisher-brand-sheet.png"><img src="publisher/docs/brand/publisher-mark.svg" alt="Publisher brand sheet" align="right" width="48" height="48"></a>

Publisher coordinates GitHub pull request delivery and brings review feedback and check results back to agents. The Attention workspace shows deliveries that need a decision and the evidence for each pull request.

[![Publisher’s Attention workspace showing two deliveries and merge evidence for the selected pull request](publisher/docs/images/operator-attention.png)](publisher/docs/images/operator-attention.png)

[Publisher guide](publisher/README.md)

## Copydesk

<a href="copydesk/docs/brand/copydesk-brand-sheet.png"><img src="copydesk/docs/brand/copydesk-mark.svg" alt="Copydesk brand sheet" align="right" width="48" height="48"></a>

Copydesk opens specifications and plans in Neovim beside the Indie conversation. Edit the draft there or send a selected passage with a comment back to the conversation.

[![A specification open in a floating Neovim pane over the conversation](indie/docs/assets/documents-sage-floating.png)](indie/docs/assets/documents-sage-floating.png)

[Copydesk guide](copydesk/README.md) · [Enable the Neovim companion](indie/docs/neovim-documents.md#enable-the-companion)

## Stagehand

<a href="stagehand/docs/brand/stagehand-brand-sheet.png"><img src="stagehand/docs/brand/stagehand-mark.svg" alt="Stagehand brand sheet" align="right" width="48" height="48"></a>

Stagehand’s `worktree` command creates and tracks Git worktrees, protects active work, and supports explicit cleanup.

Use `stagehand --help` for inventory, task allocation, limits, and cleanup.

[Stagehand guide](stagehand/README.md)

## OneSheet

OneSheet helps agents explain a pull request with static source evidence, commit-pinned citations, and a focused diagram. Install the optional CLI with `just install-one-sheet` using Rust and a C toolchain. The [OneSheet guide](one-sheet/README.md) covers independent use, and the [PR evidence workflow](docs/pr-evidence.md) covers Indie, Producer, and Publisher handoff.

## Releases

The [releases](https://github.com/lanej/studio/releases) use `studio-vMAJOR.MINOR.PATCH` tags. Each release has a source archive, a manifest identifying the commit and component versions, and checksum-verified Stagehand binaries for macOS and Linux on ARM64 and x86-64. To install a specific release, check out its tag before running `just install`.

## Issues and project history

File new [issues](https://github.com/lanej/studio/issues) and open [pull requests](https://github.com/lanej/studio/pulls) in Studio. The former [Producer](https://github.com/lanej/producer), [Publisher](https://github.com/lanej/publisher), [Copydesk](https://github.com/lanej/copydesk), and [Worktree Manager](https://github.com/lanej/worktree-manager) repositories are archived and remain readable. Open issues moved here with redirects. The [history index](migration/history.md) links to original issues, pull requests, and releases.

See the [documentation site guide](docs-site/README.md) for local builds and page sources.
