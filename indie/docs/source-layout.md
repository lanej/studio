# Source layout

Studio groups application source by the capability that owns its behavior. A directory can contain that capability's contracts, decisions, state, adapters and views. Role entrypoints compose those capabilities for a particular Pi host. Use this guide to choose a file's home; the [architecture guide](architecture.md) describes the workflows and their authority boundaries.

## Application directories

| Directory | Purpose and placement |
| --- | --- |
| [`activation/`](../activation/) | Loaded package identity, activation admission and background-authority checks. The Pi adapter is [`extension.ts`](../activation/extension.ts); activation keeps running sessions and unsettled work fenced during activation. |
| [`code-intelligence/`](../code-intelligence/) | Language services, diagnostics, source scopes, edits and syntax observations. Shell, heredoc and embedded workflow-language parsing live beside the Tree-sitter loader. Tool-specific display consumes those observations. |
| [`components/`](../components/) | Studio-owned terminal presentation shared across capabilities: pane framing and focus, semantic review fields and choices, Markdown/detail panels, navigation, key hints, status keys and terminal links. Use the shared Pi component API and semantic theme roles. |
| [`config/`](../config/) | Supporting application configuration concerns. [`state.ts`](../config/state.ts) supplies shared `stateDirectory()` resolution from `STUDIO_STATE_DIR` or the XDG default; individual capabilities own their records and stores. |
| [`decision/`](../decision/) | The shared operator-question contract, model tool and focused decision panel. Morris uses the same panel as standalone questions. |
| [`delegation/`](../delegation/) | Delegated-work contracts, retained records, snapshot tools, worktree handling and isolated child execution. The runner and its declaration stay together; lead command/tool registration lives in [`lead/extensions/delegation.ts`](../lead/extensions/delegation.ts). |
| [`visual-workspace/`](../visual-workspace/) | Shared tab and buffer state, directional navigation and fullscreen composition for the daily lead. |
| [`diagram/`](../diagram/) | Diagram models, projection, rendering, artifacts and the inspector/tool adapters. Diagram-specific views stay with this capability. |
| [`discovery/`](../discovery/) | Saved discovery, project/conversation binding, draft ownership, handoff review and supervision of the approved goal. Its store owns the corresponding atomic guards. |
| [`documents/`](../documents/) | The Studio document host and editor/workspace adapters. Translate editor requests into planning operations; planning owns accepted document revisions. |
| [`execution/`](../execution/) | Handoff and retained execution contracts, task-bound sessions, and Git, Beads, and verification operations shared with [Producer](https://github.com/lanej/producer). Producer owns its supervisor, worker hosts, verification runner, delivery, and dashboard. |
| [`integrations/`](../integrations/) | External availability and protocol adapters: Beads CLI access, Publisher commands, Pi contracts/model catalog and Zellij communication. These supply observations and perform requested effects; the owning capability decides what those observations authorize. |
| [`lead/`](../lead/) | Lead-specific presentation and host composition, including the footer and its Git observations. [`extensions/`](../lead/extensions/) contains lead command, tool and event wiring shared by the daily and managed leads where appropriate. |
| [`model-tools/`](../model-tools/) | Model-specific tool dialects, tool-operation policy and tool rendering. Shell previews, search highlighting and file read rendering compose the same renderer chain. The [local image loader](../model-tools/markdown-images.ts) resolves assets for expanded Markdown reads. |
| [`openspec/`](../openspec/) | Repository-local native OpenSpec CLI observations, artifact inspection and guarded checkbox/approval binding. Native JSON remains authoritative. |
| [`planning/`](../planning/) | Plan/document contracts, graph rules, revisions, feedback, path ownership and operation witnesses. Plan graphs, call previews and approval views stay here because they interpret planning contracts. |
| [`reviewer/`](../reviewer/) | Shared independent-review guidance. [`contract.ts`](../reviewer/contract.ts) supplies the reading procedure used by runtime and delegated reviewers. |
| [`sessions/`](../sessions/) | Conversation launch, forks, prompt-loop control, session state and idle behavior. These concern conversation lifetime, independently of a task's execution state. |
| [`socrates/`](../socrates/) | The Morris specification model, evidence, property assessment, readiness, freeze rules and views. Both leads register Morris through [`lead/extensions/socrates.ts`](../lead/extensions/socrates.ts). |
| [`tasks/`](../tasks/) | Task and service contracts, trees, formatting, configured sources, read models and task/worker panels. [`service.ts`](../tasks/service.ts) applies Studio's guarded task operations against Beads; views use the appropriate execution or service guard for actions. |
| [`worker/`](../worker/) | Worker-specific Pi adapters. [`extensions/`](../worker/extensions/) owns assignment input and submission wiring, explicitly loaded by the receiving host. |

## What remains at the root

The root contains package metadata, build configuration, the main project guides and a small set of application-wide modules. These exceptions have concrete consumers and should retain narrow responsibilities.

| Module | Reason for its location |
| --- | --- |
| [`cli.ts`](../cli.ts) | The CLI composition entrypoint used by the package launcher. Commands delegate to their owning capability. |
| [`justfile`](../justfile) | Optional shortcuts for the Bun scripts used to install, configure, and verify the checkout. |
| [`extension.ts`](../extension.ts) | The Pi package entrypoint declared in [`package.json`](../package.json), composing daily and managed lead behavior. |
| [`worker-extension.ts`](../worker-extension.ts) | The explicitly loaded task-bound host entrypoint, selecting managed-lead or ordinary worker wiring from the admitted binding. |
| [`config.ts`](../config.ts) | The application configuration schema, loading, defaults and model selections used across hosts and capabilities. |
| [`pane-keybindings-config.ts`](../pane-keybindings-config.ts) | The configuration grammar and defaults used by both the CLI and UI. Its Pi dependency is type-only; preserve that separation from runtime key matching in [`components/pane-keybindings.ts`](../components/pane-keybindings.ts). |
| [`package-resources.ts`](../package-resources.ts) | The installed package-root anchor and resource checks. Its location is significant because `packageRoot` is derived from `import.meta.url`. |
| [`process.ts`](../process.ts) | Shared subprocess execution and process-identity observations used by activation, integrations and execution. Workflow admission and recovery decisions remain with their capabilities. |

## Placement and dependencies

Choose the owner from the behavior being changed. A reusable visual primitive belongs in `components/`; a view that interprets a plan, task or execution receipt belongs with that capability. For example, [`components/panels.ts`](../components/panels.ts) renders generic content, while [`planning/approval.ts`](../planning/approval.ts) understands a plan review and composes those shared primitives.

Keep role adapters separate from shared contracts. A lead tool is registered in `lead/extensions/`, but the plan it reads is defined in [`planning/plan.ts`](../planning/plan.ts). Callers and stores import that contract directly from planning. Give an adapter observed facts, call the owning decision function and reuse the result for both enforcement and explanation. Transaction-sensitive revision or ownership checks belong at the authoritative state boundary.

Keep external mechanics separate from workflow decisions. [`integrations/publisher-cli.ts`](../integrations/publisher-cli.ts) invokes Publisher and decodes its response; execution decides how a publication observation changes an attempt. The same principle applies when a capability's own service wraps an external client: the [task service](../tasks/service.ts) owns Studio's task guards, while the vendored Beads client supplies the HTTP contract.

Studio's supervisor owns scheduling and retained execution receipts. Beads owns task readiness and claims, the worktree manager owns checkout allocation, Publisher owns publication and merge observations, and Zellij owns terminal placement. Gate optional integration effects on explicit configuration and availability. A local view or successful process exit cannot replace the receipt from the authority that owns the operation. See [runtime ownership](../RUNTIME.md#independent-ownership).

### Task-bound sessions and supervised execution

| Execution path | Owning modules |
| --- | --- |
| Task-bound lead/worker sessions | [`interactive-attempts.ts`](../execution/interactive-attempts.ts) owns `Attempts` and `Phase`; [`interactive-launch.ts`](../execution/interactive-launch.ts), [`interactive-verification.ts`](../execution/interactive-verification.ts), [`interactive-delivery.ts`](../execution/interactive-delivery.ts) and [`interactive-archive.ts`](../execution/interactive-archive.ts) own that session lifecycle. |
| Supervised runtime | [`store.ts`](../execution/store.ts), [`phase.ts`](../execution/phase.ts) and [`supervisor.ts`](https://github.com/lanej/producer/blob/main/runtime/supervisor.ts) own runtime attempts, `ExecutionPhase`, scheduling and recovery. Runtime host/placement adapters, including retained interactive hosts, remain within this capability. |

Share operations and contracts when both paths need the same behavior, as with [`verification-checks.ts`](../execution/verification-checks.ts) and [`verification-contract.ts`](../execution/verification-contract.ts). Preserve each path's state model and recovery authority. Moving source files does not change saved state locations or migrate records. Consumers of [`config/state.ts`](../config/state.ts) use its shared state-directory resolver. Delegation retains its existing XDG-based [`stateHome()`](../delegation/store.ts), which does not consult `STUDIO_STATE_DIR`; this reorganization preserves both layouts.

## Package support and verification

| Directory | Purpose |
| --- | --- |
| [`resources/`](../resources/) | Bundled themes, semantic mappings, prompts and other runtime resources. Resolve them from the installed package, independently of the caller's working directory. |
| [`vendor/`](../vendor/) | Pinned source dependencies and their provenance/licenses. Follow [extraction guidance](../EXTRACTION.md) before updates. |
| [`generated/`](../generated/) | Generated protocol bindings and upstream provenance. Regenerate through the authored scripts. |
| [`patches/`](../patches/) | Reviewed patches to pinned dependencies, applied during installation. |
| [`scripts/`](../scripts/) | Launchers, installation/export tooling, source identity, generation and quality/CI selection. |
| [`tests/`](../tests/) | Automated checks of contracts, decisions, presentation and integration boundaries, with local fixtures/helpers. |
| [`acceptance/`](../acceptance/) | Native host, terminal and external-service fixtures that exercise normal entrypoints with isolated state. The [syntax capture](../acceptance/syntax-capture.md) exports production component ANSI without starting a host. See [local setup](../acceptance/local-run.md). |
| [`docs/`](./) | Architecture and usage guides, design explanations and retained visual evidence. |
| [`.github/`](../.github/) | Workflow definitions, path-based suite selection and the pull-request template. |
| [`.typescript-quality/`](../.typescript-quality/) | Pinned quality tools and the strict TypeScript/lint profiles. |
| [`.agents/`](../.agents/) and [`.publisher/`](../.publisher/) | Repository authoring guidance and the pull-request publication contract. |

## Relocating a module

1. Choose its capability owner and split mixed responsibilities where necessary. Keep shared contracts importable without loading role registration or presentation.
2. Update imports, dynamic imports, explicit host loaders and paths embedded in launchers or generated acceptance code. Recheck `import.meta.url`, resource resolution and the source identity used to determine what a running host loaded.
3. Update [`source-files.json`](../source-files.json) so manifest-only exports include the same entrypoint graph as Git-backed exports.
4. Update affected [workflow path filters](../../.github/workflows/) and check selection through [`scripts/ci-selection.ts`](../scripts/ci-selection.ts). A move from root `*.ts` into a directory must preserve its consumers' suites.
5. Update the architecture/layout links, run `bun run check`, and exercise the affected native entrypoint. Source-export and CI-selection checks cover packaging and suite reachability; native fixtures cover the host behavior those modules support.
