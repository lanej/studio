import { registerWorkspace } from "./lead/extensions/workspace.ts";
import { defaultPaneKeybindings, type PaneKeybindings } from "./components/pane-keybindings.ts";
import {
  hasUncertainChildWork,
  registerSessionForks,
  registerPromptLoops,
} from "./sessions/extension.ts";
import { registerUserApproval } from "./lead/extensions/user-approval.ts";
import { registerModelTools } from "./model-tools/extension.ts";
import { registerHistoryBindings } from "./lead/extensions/history-keybindings.ts";
import { registerPromptEditor } from "./lead/extensions/history.ts";
import { TaskPanel, type OpenTasks } from "./tasks/panel.ts";
import { createTaskPanelSource } from "./tasks/source.ts";
import { isDeepStrictEqual } from "node:util";
import { registerProjectPolicy } from "./execution/policy.ts";
import { registerDiscovery } from "./discovery/extension.ts";
import { runtimeModelAllowed } from "./execution/profile.ts";
import {
  activationAdmissionBlocked,
  registerActivation,
  registerActivationAdmission,
} from "./activation/extension.ts";
import { registerCodeIntelligence } from "./code-intelligence/extension.ts";
import { inspectIntegrations } from "./integrations/availability.ts";
import { registerDiagrams } from "./diagram/extension.ts";
import { installStartupPieces } from "./lead/startup-pieces.ts";
import { registerMermaidPreview } from "./diagram/mermaid-preview.ts";
import { registerSvgTool } from "./diagram/svg-tool.ts";
import { registerMermaidTool } from "./diagram/mermaid-tool.ts";
import { registerSearchRendering } from "./model-tools/search-renderer.ts";
import { registerCodemodeRendering } from "./model-tools/codemode-renderer.ts";
import { registerFetchRendering } from "./model-tools/fetch-renderer.ts";
import { registerReadRendering } from "./model-tools/read-renderer.ts";
import { installFooter } from "./lead/footer.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { registerArchives } from "./lead/extensions/archives.ts";
import { registerDirectory } from "./lead/extensions/directory.ts";
import {
  admittedDelegation,
  admittedDelegationEffect,
  registerDelegation,
} from "./lead/extensions/delegation.ts";
import { dispatchGate } from "./execution/capabilities.ts";
import { type StudioConfig, defaultDisplayRefresh, loadConfig, requireProfile } from "./config.ts";
import { contextSize, idleLabels, type IdleStatus } from "./sessions/idle-status.ts";
import { IdleSession, type IdleSessionHost } from "./sessions/idle.ts";
import { isEntry, PiEntryType, PiEvent, PiMode, piModeSchema } from "./integrations/pi-contract.ts";
import { registerConversationApi } from "./lead/extensions/conversation.ts";
import { registerDocumentWorkspace } from "./documents/workspace.ts";
import { loadTerminalTheme } from "./lead/terminal-theme.ts";
import { registerPlanningDocuments, getPlanningDocuments } from "./planning/documents.ts";
import { registerPersonalMemory } from "./lead/extensions/personal-memory.ts";
import { registerAttendance } from "./sessions/attendance.ts";
import { registerIdleTrim } from "./lead/extensions/idle-trim.ts";
import { registerMantleWebSearch } from "./lead/extensions/mantle-web-search.ts";
import { registerMantleCacheTrace } from "./lead/extensions/mantle-cache-trace.ts";
import { registerLeadToolSearch } from "./lead/extensions/tool-search.ts";

const attemptType = "studio:idle-attempt";
const attemptSchema = z.object({ historyId: z.string() });

interface ManagedLead {
  approvalPending: () => boolean;
  activationBlocked?: () => boolean;
  trackedPullRequest: () => string | undefined;
}

// Pi collects extension shortcuts during loading. Invalid configuration is reported
// by session initialization; a managed lead must still install its other controls.
async function loadStartupConfig(): Promise<StudioConfig | undefined> {
  try {
    return await loadConfig();
  } catch {
    return undefined;
  }
}

export async function loadLeadKeybindings(): Promise<PaneKeybindings> {
  return (await loadStartupConfig())?.keybindings ?? defaultPaneKeybindings;
}

export default async function studioExtension(
  pi: ExtensionAPI,
  managed?: ManagedLead,
): Promise<void> {
  const config = await loadStartupConfig();
  registerStudio(
    pi,
    managed,
    config?.keybindings ?? defaultPaneKeybindings,
    config?.profile,
    config?.display.mermaid.min_label_cell_ratio,
    config?.lead.tools.tool_search_routes,
    config?.integrations.zellij.enabled === true,
  );
  if (managed === undefined && config?.mantleCacheTrace.enabled === true) {
    registerMantleCacheTrace(pi);
  }

  if (managed === undefined) {
    await registerPersonalMemory(pi);
  }
}

export function registerStudio(
  pi: ExtensionAPI,
  managed: ManagedLead | undefined,
  keybindings: PaneKeybindings,
  startupProfile?: StudioConfig["profile"],
  startupMermaidRatio?: number,
  toolSearchRoutes: readonly string[] = [],
  workspaceShortcuts = false,
): OpenTasks {
  registerPlanningDocuments(pi);
  registerAttendance(pi);
  registerHistoryBindings(pi);
  registerUserApproval(pi);
  registerPromptEditor(pi, managed === undefined ? keybindings.history : undefined);
  registerActivationAdmission(pi);
  registerSessionForks(pi);
  const intelligence = registerCodeIntelligence(pi);
  registerModelTools(pi, { coding: managed === undefined });
  const idle = new IdleSession();
  const tasks = new TaskPanel();
  let removeInputListener: (() => void) | undefined;
  let lifecycle = 0;
  let displayRefresh = defaultDisplayRefresh;
  let trimConfig: StudioConfig["idleTrim"] | undefined;
  let compactShellResults = false;

  const discovery = !managed
    ? registerDiscovery(
        pi,
        () => {
          tasks.close();
        },
        openTasks,
        keybindings,
      )
    : undefined;
  // A resumed plan can paint before the session initialization hook runs.
  discovery?.setWorkerProfile(startupProfile);
  if (discovery) {
    registerProjectPolicy(pi, (ctx) => discovery.runtimeHandoff(ctx)?.target);
  }

  const webPackage = process.env["STUDIO_LEAD_WEB_PACKAGE"] ?? "";
  if (discovery && webPackage !== "" && process.env["STUDIO_ATTEMPT"] === undefined) {
    registerMantleWebSearch(pi, discovery.supervisionActive);
  }

  registerDocumentWorkspace(pi);
  const documentPending = () => getPlanningDocuments(pi)?.pending() === true;
  if (managed === undefined) {
    registerConversationApi(
      pi,
      (ctx) =>
        documentPending() ||
        activationAdmissionBlocked() ||
        discovery?.blocksConversationInput(ctx) === true,
    );
  }

  pi.on("session_before_switch", () => (documentPending() ? { cancel: true } : undefined));
  pi.on("session_before_fork", () => (documentPending() ? { cancel: true } : undefined));
  pi.on("session_before_tree", () => (documentPending() ? { cancel: true } : undefined));
  const delegation = registerDelegation(
    pi,
    () => {
      idle.terminalInput();
    },
    keybindings,
    discovery?.selectedId,
  );
  const idleStatus: IdleStatus = {};
  const trimDeadline = managed
    ? undefined
    : registerIdleTrim(
        pi,
        () => trimConfig,
        (ctx) =>
          activationAdmissionBlocked() ||
          documentPending() ||
          discovery?.pending() === true ||
          delegation.blocks(ctx.sessionManager.getSessionId()) ||
          hasUncertainChildWork(ctx),
        idleStatus,
        discovery?.refinementContext,
        discovery?.selectedId,
        () => compactShellResults,
      );
  registerActivation(
    pi,
    (ctx) =>
      documentPending() ||
      discovery?.pending() === true ||
      managed?.approvalPending() === true ||
      managed?.activationBlocked?.() === true ||
      delegation.blocks(ctx.sessionManager.getSessionId()),
    discovery?.selectedId,
  );
  registerPromptLoops(
    pi,
    (ctx) =>
      managed !== undefined ||
      documentPending() ||
      discovery?.pending() === true ||
      delegation.blocks(ctx.sessionManager.getSessionId()),
    (name, ctx) => admittedDelegationEffect(pi, name, ctx.model?.id),
  );
  registerArchives(pi);
  const readDirectory = registerDirectory(
    pi,
    (sessionId) =>
      documentPending() || delegation.blocks(sessionId) || discovery?.pending() === true,
  );
  registerDiagrams(pi, keybindings.diagram);
  if (discovery !== undefined) {
    const inPlanning = (ctx: ExtensionContext) =>
      discovery.supervisionActive() || discovery.selectedId(ctx) !== undefined;
    registerWorkspace(pi, workspaceShortcuts, inPlanning, discovery.reservedColumns);
    registerLeadToolSearch(pi, toolSearchRoutes, inPlanning);
  }

  registerMermaidPreview(pi);
  registerMermaidTool(pi, keybindings.diagram, startupMermaidRatio);
  registerSvgTool(pi);
  registerSearchRendering(pi);
  registerCodemodeRendering(pi);
  registerFetchRendering(pi);
  registerReadRendering(pi, readDirectory);
  const release = () => {
    lifecycle++;
    trimConfig = undefined;
    compactShellResults = false;
    idle.stop();
    removeInputListener?.();
    removeInputListener = undefined;
  };

  const initialize = async (ctx: ExtensionContext) => {
    release();
    const generation = lifecycle;
    try {
      ctx.ui.setStatus("studio", undefined);
      const config = await loadConfig();
      if (generation !== lifecycle) {
        return;
      }

      discovery?.setWorkerProfile(config.profile);
      trimConfig = config.idleTrim;
      compactShellResults = config.lead.tools.compact_shell_results;
      const mode = piModeSchema.parse(ctx.mode);
      displayRefresh = config.display.refresh;
      if (mode === PiMode.Tui) {
        if (!managed) {
          installStartupPieces(ctx.ui, config);
        }

        if (config.display.theme !== undefined) {
          try {
            const theme = await loadTerminalTheme(config.display.theme, ctx.ui);
            if (generation !== lifecycle) {
              return;
            }

            const result = ctx.ui.setTheme(theme);
            if (!result.success) {
              ctx.ui.notify(result.error ?? "Pi refused the Studio theme.", "error");
            }
          } catch (error) {
            if (generation !== lifecycle) {
              return;
            }

            ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
          }
        }

        installFooter(
          ctx,
          () => pi.getThinkingLevel(),
          managed?.trackedPullRequest,
          displayRefresh.git_footer_ms,
          () =>
            idleLabels(
              { ...idleStatus, compactAt: idle.compactAt, trimAt: trimDeadline?.(ctx) },
              false,
            ),
        );
      }

      if (!config.idleCompaction.enabled || mode !== PiMode.Tui) {
        return;
      }

      const entries = () => ctx.sessionManager.getBranch();
      const history = () =>
        [...entries()].reverse().find((entry) => isEntry(entry, PiEntryType.Message))?.id ?? null;
      const host: IdleSessionHost = {
        snapshot: () => ({
          sessionId: ctx.sessionManager.getSessionId(),
          // The controller compares this leaf within its idle window; persisted markers use message identity.
          branchId: ctx.sessionManager.getLeafId(),
          historyId: history(),
          settled: ctx.isIdle(),
          pendingInput:
            ctx.hasPendingMessages() ||
            documentPending() ||
            managed?.approvalPending() === true ||
            discovery?.pending() === true ||
            delegation.blocks(ctx.sessionManager.getSessionId()),
          editorText: ctx.ui.getEditorText(),
          percent: ctx.getContextUsage()?.percent ?? null,
        }),
        compact: (callbacks) => {
          const session = ctx.sessionManager.getSessionId();
          const before = contextSize(ctx.sessionManager.buildSessionProjection().messages);
          ctx.compact({
            customInstructions:
              "Preserve task and workspace identity, accepted scope and criteria, worktree and source references, delegated findings, outstanding decisions, and pending or uncertain external effects. Keep observed task text distinct from accepted authorization.",
            onComplete: () => {
              if (ctx.sessionManager.getSessionId() === session) {
                idleStatus.compacted = {
                  before,
                  after: contextSize(ctx.sessionManager.buildSessionProjection().messages),
                  at: Date.now(),
                };
              }

              callbacks.complete();
            },
            onError: (error) => {
              callbacks.error(error);
            },
          });
        },
        recordAttempt: (historyId) => {
          pi.appendEntry(attemptType, { historyId });
        },
        notify: (error) => {
          ctx.ui.notify(
            `Idle compaction failed: ${error.message}. Use /compact to retry.`,
            "error",
          );
        },
        schedule: (callback, delay) => {
          const timer = setTimeout(callback, delay);
          timer.unref();

          return () => {
            clearTimeout(timer);
          };
        },
      };
      const marker = [...entries()]
        .reverse()
        .find((entry) => isEntry(entry, PiEntryType.Custom) && entry.customType === attemptType);
      const markedHistory = attemptSchema.safeParse(
        marker && isEntry(marker, PiEntryType.Custom) ? marker.data : undefined,
      );
      // Native/manual compaction also satisfies the current history; metadata entries must not retrigger it.
      const lastCompact = [...entries()]
        .reverse()
        .findIndex((entry) => isEntry(entry, PiEntryType.Compaction));
      const lastMessage = [...entries()]
        .reverse()
        .findIndex((entry) => isEntry(entry, PiEntryType.Message));
      idle.initialize(
        host,
        config.idleCompaction.idleMs,
        config.idleCompaction.minimumContextPercent,
        lastCompact >= 0 && lastCompact < lastMessage
          ? history()
          : markedHistory.success
            ? markedHistory.data.historyId
            : null,
      );
      removeInputListener = ctx.ui.onTerminalInput(() => {
        idle.terminalInput();
        return undefined;
      });
    } catch (error) {
      if (generation === lifecycle && ctx.hasUI) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    }
  };

  pi.on(PiEvent.SessionStart, async (_event, ctx) => {
    tasks.close();
    idleStatus.compacted = undefined;
    idle.newSession();
    await initialize(ctx);
  });
  pi.on(PiEvent.SessionShutdown, () => {
    tasks.close();
    release();
  });
  pi.on(PiEvent.SessionTree, async (_event, ctx) => {
    idleStatus.compacted = undefined;
    tasks.close();
    await initialize(ctx);
  });
  pi.on(PiEvent.SessionCompact, async (_event, ctx) => initialize(ctx));
  pi.on(PiEvent.ModelSelect, (_event, ctx) => {
    delegation.syncTool(ctx);
  });
  pi.on(PiEvent.Input, () => {
    idle.activity();
  });
  pi.on(PiEvent.AgentStart, () => {
    idle.agentStart();
  });
  pi.on(PiEvent.AgentSettled, () => {
    idle.agentSettled();
  });
  pi.on(PiEvent.PromptStart, () => {
    idle.promptStart();
  });
  pi.on(PiEvent.PromptEnd, () => {
    idle.promptEnd();
  });
  pi.on(PiEvent.ToolStart, (event, ctx) => {
    if (admittedDelegation(pi, event.toolName, ctx.model?.id)) {
      idle.activity();
    } else {
      idle.toolStart(event.toolName);
    }
  });

  pi.registerCommand("tasks", {
    description: "Open the task browser or inspect a Beads task by ID",
    handler: async (argument, ctx) => {
      const beadId = argument.trim();
      if (beadId === "close") {
        tasks.close();
        return;
      }

      await openTasks(ctx, beadId.length === 0 ? undefined : beadId);
    },
  });

  async function openTasks(
    ctx: ExtensionContext,
    beadId?: string,
    authority?: StudioConfig["beadsService"],
  ): Promise<void> {
    const handoff = discovery?.runtimeHandoff(ctx);
    if (authority && discovery && !isDeepStrictEqual(authority, handoff?.target.source)) {
      return;
    }

    if (discovery && !handoff) {
      ctx.ui.notify("Approve a Morris plan to open its task runtime.", "info");
      return;
    }

    const generation = lifecycle;
    await tasks.open(
      ctx,
      async (current) => {
        const config = await loadConfig();
        if (
          !current() ||
          generation !== lifecycle ||
          discovery?.runtimeHandoff(ctx)?.operation !== handoff?.operation
        ) {
          return;
        }

        const source = createTaskPanelSource(config, {
          authority: authority ?? handoff?.target.source,
          cwd: ctx.cwd,
          editAnswer: (question, taskTitle) => tasks.editAnswer(ctx, question, taskTitle),
        });
        if (!source) {
          ctx.ui.notify(
            "Configure a Beads service or read-only workspace in your Studio configuration. Run indie config --example for a service example.",
            "warning",
          );
        }

        return source;
      },
      beadId,
      keybindings,
      displayRefresh.tasks_ms,
    );
  }

  pi.registerCommand("studio-profile", {
    description: "Apply the globally configured Studio lead model",
    async handler(argument, ctx) {
      if (argument.trim() !== "") {
        ctx.ui.notify(
          "Use /studio-profile without arguments; configure the profile globally",
          "warning",
        );
        return;
      }

      if (managed || process.env["STUDIO_ATTEMPT"] !== undefined) {
        ctx.ui.notify("Managed tasks retain their admitted model", "warning");
        return;
      }

      if (
        !ctx.isIdle() ||
        ctx.hasPendingMessages() ||
        documentPending() ||
        delegation.blocks(ctx.sessionManager.getSessionId())
      ) {
        ctx.ui.notify(
          "Wait for the conversation and delegated work to settle before applying the profile",
          "warning",
        );
        return;
      }

      try {
        const profile = requireProfile(await loadConfig());
        const { lead } = profile;
        const model = ctx.modelRegistry.find(lead.provider, lead.model);
        if (!model || !runtimeModelAllowed(undefined, model) || !(await pi.setModel(model))) {
          throw new Error(
            `Cannot apply ${lead.provider}/${lead.model}. Check its Pi registry entry and authentication; the current model is still active.`,
          );
        }

        discovery?.setWorkerProfile(profile);
        pi.setThinkingLevel(lead.reasoning);
        await delegation.refresh(ctx);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerCommand("studio-status", {
    description: "Inspect the Studio capability boundary",
    handler: async (_argument, ctx) => {
      const integrations = await inspectIntegrations(await loadConfig());
      const summary = Object.entries(integrations)
        .map(([name, state]) => `${name}: ${state.available ? "available" : state.reason}`)
        .join("\n");
      ctx.ui.notify(`${summary}\n${dispatchGate.reason}\n${intelligence.status()}`, "info");
    },
  });
  return openTasks;
}
