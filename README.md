<h1><img src="indie/docs/brand/studio-lockup-midnight.svg" alt="Studio" width="420"></h1>

Studio is a suite of tools for building software with coding agents. Start with a conversation in Indie, turn larger changes into an approved plan, and follow the work through execution and pull request review. The tools share one repository and release, and each has its own setup guide.

[Install the collection](#install-the-collection) · [Start with Indie](#start-with-indie) · [Brand sheets](docs/branding.md)

## Install the collection

On macOS or Linux, install Git, Just, Bun 1.4.5 or newer, Go, and the GitHub CLI. The [Stagehand Go module](stagehand/go.mod) records the toolchain version.

```sh
git clone https://github.com/lanej/studio.git ~/src/studio
cd ~/src/studio
just install
```

The installer sets up Indie with its bundled Copydesk runtime, links the `producer` command to this checkout, installs Publisher and its service definition, and builds Stagehand's `worktree` command. Add `~/.local/bin` to your `PATH` and keep the checkout at that path to run Producer. Use the [Publisher service guide](publisher/docs/local-install.md) to start Publisher. Enable the [Neovim companion](indie/docs/neovim-documents.md#enable-the-companion) to use Copydesk from Indie.

Use `just install` for a fresh install. If you already run Publisher, follow its [service upgrade guidance](publisher/docs/local-install.md). If you use the [dotfiles workstation configuration](https://github.com/lanej/dotfiles), `project-update update studio` manages the whole collection.

## Start with Indie

Indie is Studio’s terminal app for working with Pi. It can explore a codebase, make a local change, or guide you through a specification and plan. For everyday coding, Indie can run on its own.

Installation requires Git and Bun 1.4.5 or newer on macOS or Linux.

```sh
git clone https://github.com/lanej/studio.git ~/src/studio
cd ~/src/studio/indie
bun run install:local
```

Add `~/.local/bin` to your `PATH` if needed, then run `indie` from the project you want to work on. If you’re upgrading from the former Studio app, the installer retires the recognized `studio` launcher and keeps existing settings and session data in place. See the [Indie guide](indie/docs/guide.md) for configuration and [Indie at work](indie/README.md#see-indie-at-work) for examples.

## Add the tools you need

| Tool | What it does |
| --- | --- |
| [Indie](indie/README.md) | Opens the Pi conversation and keeps specifications, plans, and approvals in context. |
| [Producer](producer/README.md) | Schedules approved tasks, supervises workers, and records verification evidence. |
| [Publisher](publisher/README.md) | Coordinates GitHub pull request delivery and brings review feedback and status updates back to agents. |
| [Copydesk](copydesk/README.md) | Lets you edit specifications and plans in Neovim and send feedback to the owning conversation. |
| [Stagehand](stagehand/README.md) | Creates and tracks Git worktrees through the `worktree` command. It protects active work and supports explicit cleanup. |

For managed work, [configure Indie’s runtime integrations](indie/RUNTIME.md#independent-ownership). To review plans alongside the conversation, [enable Indie’s Neovim companion](indie/docs/neovim-documents.md#enable-the-companion).

## Releases

The [releases](https://github.com/lanej/studio/releases) use `studio-vMAJOR.MINOR.PATCH` tags. Each release has a source archive, a manifest identifying the commit and component versions, and checksum-verified Stagehand binaries for macOS and Linux on ARM64 and x86-64. To install a specific release, check out its tag before running `just install`.

## Issues and project history

File new [issues](https://github.com/lanej/studio/issues) and open [pull requests](https://github.com/lanej/studio/pulls) in Studio. The former [Producer](https://github.com/lanej/producer), [Publisher](https://github.com/lanej/publisher), [Copydesk](https://github.com/lanej/copydesk), and [Worktree Manager](https://github.com/lanej/worktree-manager) repositories are archived and remain readable. Open issues moved here with redirects. The [history index](migration/history.md) links to original issues, pull requests, and releases.
