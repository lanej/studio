import { defaultPaneKeybindings, type PaneKeybindings } from "../components/pane-keybindings.ts";
import { pickLeadPane } from "../components/floating-pane-picker.ts";
import type { OpenTasks } from "../tasks/panel.ts";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import {
  ActivityState,
  conditionCounts,
  createStatusBoard,
  type StatusColumn,
  type Activity,
  type StatusTheme,
} from "@lanej/pi-components";
import { coverageBasisCurrent, coverageProperties, draftCoverage } from "./assessment.ts";
import { hasSettledDeliveryPolicy, specificationGaps, SpecStatus } from "./spec.ts";
import {
  type AssessedCondition,
  conditionStates,
  implementationColumn,
  specificationColumn,
} from "./columns.ts";
import {
  assessmentRevision,
  implementationPresentation,
  implementationRead,
  type ImplementationObservation,
  type ImplementationPresentation,
  type ImplementationSource,
} from "./implementation.ts";
import { createPlanInspector } from "./plan-inspector.ts";
import { planGraphColor } from "../planning/graph-renderer.ts";
import { focusTaskPane } from "../execution/interactive-launch.ts";
import { WorkerPane } from "./worker-pane.ts";
import { attachedPaneHeight, framePaneRows, paneMouse } from "../components/floating-pane.ts";
import { showWorkspace, showWorkspaceDrawer } from "../components/workspace.ts";
import { FooterStatus, morrisLabel } from "../components/status.ts";
import { renderSocratesDock, renderStatusSidebar, type WorkerSidebarView } from "./sidebar.ts";
import { renderWorkerDock } from "./worker-section.ts";
import { createImplementationWatch } from "./implementation-watch.ts";

export interface SocratesObservation extends ImplementationSource {
  id: string;
  label: string;
}

export interface SocratesActivity {
  working: boolean;
  paused: boolean;
  tool?: string | undefined;
}

export interface SocratesPresentation {
  id: string;
  title: string;
  conditions: AssessedCondition[];
  activity: Activity;
  summary: string;
  implementation: ImplementationPresentation;
  columns: StatusColumn[];
  dockColumns: StatusColumn[];
  prioritizeSpecification: boolean;
}

/** Project saved assessments and observed activity without deciding readiness. */
export function socratesPresentation(
  observation: SocratesObservation,
  live: SocratesActivity,
  beadObservation?: ImplementationObservation,
): SocratesPresentation {
  const { specification: spec, label } = observation;
  const revision = assessmentRevision(observation);
  const implementation = implementationPresentation(observation, beadObservation);
  if (!spec) {
    return {
      id: observation.id,
      title: label,
      conditions: [],
      prioritizeSpecification: false,
      activity: { state: ActivityState.Idle, label: implementation.label },
      summary: "",
      implementation,
      columns: [implementationColumn(implementation)],
      dockColumns: [implementationColumn(implementation, true)],
    };
  }

  const basisCurrent = coverageBasisCurrent(spec, revision);
  const properties = coverageProperties(spec.draft);
  const conditions = properties.map(
    (property): AssessedCondition => ({
      id: property.id,
      label: property.label,
      state: conditionStates[property.status],
      stale: property.recorded && !basisCurrent,
      details: property.reason,
      nextAction: property.nextAction,
    }),
  );
  const counts = conditionCounts(conditions);
  const outstanding = counts.satisfied + counts.notApplicable < conditions.length;
  const needsReview = outstanding || spec.pendingReview !== undefined;
  const reviewBeforeHandoff =
    spec.status === SpecStatus.Frozen &&
    observation.bead === undefined &&
    observation.approved === undefined &&
    observation.handoff === undefined &&
    needsReview;
  const summary = [
    `${String(counts.satisfied)} satisfied`,
    ...(counts.partial > 0 ? [`${String(counts.partial)} partial`] : []),
    ...(counts.open > 0 ? [`${String(counts.open)} open`] : []),
    ...(counts.stale > 0 ? [`${String(counts.stale)} recheck`] : []),
    ...(counts.notApplicable > 0 ? [`${String(counts.notApplicable)} not applicable`] : []),
  ].join(" · ");
  const focus = draftCoverage(spec.draft)?.focus;
  const focusLabel = properties.find((property) => property.id === focus)?.label;
  const activity = (): Activity => {
    if (spec.acceptedRevision !== revision) {
      return {
        state: ActivityState.Paused,
        label: "Brief changed",
        detail: "Refresh Morris before continuing",
      };
    }

    if (spec.exchange) {
      if (!spec.exchange.answer) {
        return {
          state: ActivityState.Waiting,
          label: "Waiting for your answer",
          detail: spec.exchange.prompt.question,
        };
      }

      return {
        state: live.working ? ActivityState.Working : ActivityState.Waiting,
        label: "Answer recorded",
        detail: "Awaiting incorporation into the draft",
      };
    }

    if (spec.pendingReview && (spec.status !== SpecStatus.Frozen || reviewBeforeHandoff)) {
      const labels = {
        input: ["Reviewing new input", "New input pending review"],
        plan: ["Reviewing plan changes", "Plan changes pending review"],
        "input-and-plan": ["Reviewing recent changes", "Changes pending review"],
      } as const;
      const [active, pending] = labels[spec.pendingReview.cause];

      return live.working
        ? { state: ActivityState.Working, label: active }
        : { state: ActivityState.Waiting, label: pending };
    }

    if (spec.status === SpecStatus.Frozen) {
      if (reviewBeforeHandoff) {
        return {
          state: live.working ? ActivityState.Working : ActivityState.Idle,
          label: "Review properties before handoff",
          detail: "Review the property evidence against the current breakdown.",
        };
      }

      return { state: ActivityState.Idle, label: "Specification frozen" };
    }

    if (live.working) {
      return {
        state: ActivityState.Working,
        label: "Reviewing specification",
        ...(live.tool === undefined
          ? focusLabel === undefined || !basisCurrent
            ? {}
            : { detail: `Focus · ${focusLabel}` }
          : { detail: `Tool · ${live.tool}` }),
        ...(focus === undefined || !basisCurrent ? {} : { focusId: focus }),
      };
    }

    if (live.paused) {
      return {
        state: ActivityState.Paused,
        label: "",
        detail: "Resume with /morris",
      };
    }

    if (spec.draft === null) {
      return { state: ActivityState.Idle, label: "Specification not drafted" };
    }

    if (counts.stale > 0) {
      return {
        state: ActivityState.Idle,
        label: "Assessments need review",
      };
    }

    const questions = spec.draft.blockingQuestions.length;
    if (
      questions === 0 &&
      counts.open === 0 &&
      counts.partial === 0 &&
      !observation.bead &&
      !hasSettledDeliveryPolicy(spec.draft)
    ) {
      return {
        state: ActivityState.Idle,
        label: "PR decision open",
        detail: "Settle which beads open PRs and how they merge.",
      };
    }

    return {
      state: ActivityState.Idle,
      label: questions > 0 ? "Open questions remain" : "Awaiting review",
      ...(questions > 0 ? { detail: `${String(questions)} blocking questions` } : {}),
    };
  };
  const currentActivity = activity();
  const column = specificationColumn(spec, conditions, currentActivity, implementation);
  const plan = implementationColumn(implementation, true);
  const currentActions = new Map(
    conditions.flatMap(({ id, stale, nextAction }) =>
      stale === true || nextAction === undefined ? [] : [[id, nextAction] as const],
    ),
  );

  return {
    id: observation.id,
    title: label,
    conditions,
    prioritizeSpecification:
      spec.acceptedRevision !== revision ||
      reviewBeforeHandoff ||
      (spec.status !== SpecStatus.Frozen &&
        (needsReview ||
          (observation.bead === undefined && specificationGaps(spec, revision).length > 0))),
    activity: currentActivity,
    summary,
    implementation,
    columns: [
      {
        ...column,
        groups: column.groups.map((group) =>
          group.id !== "attention"
            ? group
            : {
                ...group,
                items: group.items.map((item) => {
                  const action = currentActions.get(item.id);

                  return action === undefined
                    ? item
                    : {
                        ...item,
                        details: `${item.details ?? ""}\n\nNext action · ${action}`,
                      };
                }),
              },
        ),
      },
      implementationColumn(implementation),
    ],
    // Keep both columns in the inspector. A task list owns the passive surfaces as soon as it exists.
    dockColumns:
      implementation.rows.length > 0
        ? [plan]
        : [
            {
              ...column,
              groups: column.groups
                .filter((group) => group.id !== "requirements")
                .map((group) => ({
                  ...group,
                  showStatusLabels: false,
                  items: group.items.map((item) => ({
                    ...item,
                    summary: currentActions.get(item.id),
                  })),
                })),
            },
            plan,
          ],
  };
}

function statusTheme(theme: Theme): StatusTheme {
  return {
    accent: (text) => theme.fg("accent", text),
    muted: (text) => theme.fg("muted", text),
    success: (text) => theme.fg("success", text),
    warning: (text) => theme.fg("warning", text),
    error: (text) => theme.fg("error", text),
    review: (text) => theme.fg("thinkingHigh", text),
    bold: (text) => theme.bold(text),
    selected: (text) => theme.bg("selectedBg", text),
  };
}

// ANSI resets inside a padded row should return to the panel's text and surface.
function surface(theme: Theme, line: string, width: number): string {
  const background = theme.getBgAnsi("userMessageBg");
  const foreground = theme.getFgAnsi("text");
  const padded = truncateToWidth(line, width, "", true);

  return theme.style(
    padded
      .replaceAll("\x1b[0m", `\x1b[0m${foreground}${background}`)
      .replaceAll("\x1b[39m", foreground)
      .replaceAll("\x1b[49m", background),
    { fg: "text", bg: "userMessageBg" },
  );
}

const widgetKey = "studio:socrates";

export function sidebarWidth(columns: number): number {
  // Terminal layouts are measured in cells. Fall back to the dock before squeezing the editor.
  const minLead = 68;
  const minSidebar = 36;
  const maxSidebar = 72;
  const room = columns - minLead;
  return room < minSidebar ? 0 : Math.min(maxSidebar, room, Math.floor(columns * 0.4));
}

/** UI state is session-local; no timer or saved focus can establish agent activity. */
export function registerSocratesPresentation(
  pi: ExtensionAPI,
  read: (ctx: ExtensionContext) => SocratesObservation | undefined,
  viewSpecification: (ctx: ExtensionContext) => Promise<void>,
  openTasks?: OpenTasks,
  keybindings: PaneKeybindings = defaultPaneKeybindings,
) {
  const live: SocratesActivity = { working: false, paused: false };
  const tools = new Map<string, string>();
  const renders = new Set<() => void>();
  let snapshot: SocratesPresentation | undefined;
  let binding: SocratesObservation | undefined;
  let workerProfile: ImplementationSource["workerProfile"];
  let mounted = false;
  // Remember each layout independently when a terminal or Zellij pane is resized.
  let sidebarOpen = true;
  let decisionActive = false;
  let dockExpanded = false;
  let layoutTui: TUI | undefined;
  const usesSidebar = () =>
    layoutTui !== undefined &&
    typeof layoutTui.setRightColumn === "function" &&
    sidebarWidth(layoutTui.terminal.columns) > 0;
  let inspecting: "attached" | "workspace" | undefined;
  let drawerVisible = false;
  const workerPane = new WorkerPane();
  let workerKey: string | undefined;
  let workers: WorkerSidebarView = { rows: [] };
  const render = () => {
    for (const request of renders) {
      request();
    }
  };

  function resizeStatus(open?: boolean) {
    if (usesSidebar()) {
      sidebarOpen = open ?? !sidebarOpen;
    } else {
      dockExpanded = open ?? !dockExpanded;
    }

    render();
  }

  function project() {
    const observed = watch.observation();
    if (observed?.key !== workerKey) {
      workerPane.reset();
      workerKey = observed?.key;
    }

    workers =
      observed?.state === "current"
        ? {
            rows: observed.workers ?? [],
            evidenceError: observed.workerEvidenceError,
          }
        : {
            rows: [],
            evidenceError:
              observed?.state === "unavailable" && !binding?.openSpec
                ? (observed.message ?? "Beads could not be read.")
                : undefined,
          };
    workerPane.setRows(
      workers.rows,
      workers.evidenceError,
      observed?.state === "loading" && !binding?.openSpec,
    );
    snapshot = !binding
      ? undefined
      : socratesPresentation({ ...binding, workerProfile }, live, observed);
    render();
  }

  const watch = createImplementationWatch({ changed: project });
  const clear = (ctx: ExtensionContext) => {
    workerPane.reset();
    if (binding?.specification) {
      ctx.ui.setStatus(FooterStatus.Morris, undefined);
    }

    binding = undefined;
    snapshot = undefined;
    watch.setSource(undefined);
    if (mounted) {
      ctx.ui.setWidget(widgetKey, undefined);
    }

    mounted = false;
    render();
  };

  function reservedColumns(width: number) {
    return sidebarOpen && snapshot && !decisionActive && !drawerVisible && inspecting !== "attached"
      ? sidebarWidth(width)
      : 0;
  }

  const refresh = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) {
      return;
    }

    let observation: SocratesObservation | undefined;
    try {
      observation = read(ctx);
    } catch {
      clear(ctx);
      return;
    }
    if (!observation) {
      clear(ctx);
      return;
    }

    live.tool = [...tools.values()].at(-1);
    const hasSpecification = observation.specification !== undefined;
    if (hasSpecification !== (binding?.specification !== undefined)) {
      ctx.ui.setStatus(FooterStatus.Morris, hasSpecification ? morrisLabel : undefined);
    }

    binding = observation;
    watch.setSource(observation);
    project();
    if (mounted) {
      return;
    }

    mounted = true;
    ctx.ui.setWidget(
      widgetKey,
      (tui, theme) => {
        const repaint = () => {
          tui.requestRender();
        };
        renders.add(repaint);
        layoutTui = tui;
        tui.setRightColumn?.(
          {
            invalidate() {},
            render(width) {
              if (!snapshot) {
                return [];
              }

              return renderStatusSidebar(
                snapshot,
                { ...statusTheme(theme), lane: planGraphColor(theme) },
                width,
                tui.terminal.rows,
                workers,
              ).map((line) => surface(theme, line, width));
            },
          },
          reservedColumns,
        );

        return {
          invalidate() {},
          dispose() {
            workerPane.close();
            tui.setRightColumn?.(undefined);
            layoutTui = undefined;
            renders.delete(repaint);
          },
          render(width) {
            if (
              !snapshot ||
              decisionActive ||
              drawerVisible ||
              inspecting === "attached" ||
              usesSidebar()
            ) {
              return [];
            }

            const hasWorkers = workers.rows.length > 0 || workers.evidenceError !== undefined;
            const limit = (dockExpanded ? 8 : 3) + Number(hasWorkers);
            const maxRows = Math.max(1, Math.min(limit, Math.floor(tui.terminal.rows / 3)));
            const colors = statusTheme(theme);
            // In a very short terminal the pending question takes priority over the plan.
            const roster = renderWorkerDock(
              workers,
              colors,
              width,
              maxRows >= 4 ? maxRows - 1 : maxRows,
              dockExpanded,
              (text) => theme.fg("border", text),
            );
            const rows = renderSocratesDock(
              snapshot,
              { ...colors, lane: planGraphColor(theme) },
              Math.max(0, width - 3),
              maxRows - roster.length,
              dockExpanded,
            );

            return [...rows.map((row) => `  ${row}`), ...roster].map((line) =>
              surface(theme, line, width),
            );
          },
        };
      },
      { placement: "aboveEditor" },
    );
  };
  const reset = (ctx: ExtensionContext) => {
    live.working = false;
    live.paused = false;
    tools.clear();
    clear(ctx);
    refresh(ctx);
  };

  pi.on("session_start", (_event, ctx) => {
    reset(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    reset(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    clear(ctx);
  });
  pi.on("agent_start", (_event, ctx) => {
    live.working = true;
    live.paused = false;
    refresh(ctx);
  });
  pi.on("agent_settled", (event, ctx) => {
    live.working = false;
    live.paused = event.aborted;
    tools.clear();
    refresh(ctx);
  });
  pi.on("tool_execution_start", (event, ctx) => {
    tools.set(event.toolCallId, event.toolName);
    refresh(ctx);
  });
  pi.on("tool_execution_end", (event, ctx) => {
    tools.delete(event.toolCallId);
    refresh(ctx);
  });
  pi.on("session_compact", (_event, ctx) => {
    refresh(ctx);
  });

  async function inspect(
    ctx: ExtensionContext,
    column?: "implementation",
    toggleDone?: (key: string, token?: string) => void,
  ) {
    refresh(ctx);
    const initial = snapshot;
    if (!initial) {
      ctx.ui.notify(
        column === "implementation"
          ? "No plan drafted yet."
          : "No specification or implementation breakdown selected.",
        "info",
      );
      return;
    }

    if (inspecting !== undefined) {
      return;
    }

    inspecting = binding?.specification ? "workspace" : "attached";
    render();
    const create = (
      tui: TUI,
      theme: Theme,
      done: (result: undefined) => void,
      height: () => number,
    ): Component & { dispose(): void } => {
      const options = {
        title: initial.title,
        theme: statusTheme(theme),
        height: () => Math.max(0, height() - 1),
        requestRender: () => {
          tui.requestRender();
        },
        onClose: () => {
          done(undefined);
        },
      };
      const panel =
        column === "implementation"
          ? createPlanInspector(initial.implementation, theme, {
              ...options,
              keybindings: keybindings.plan,
              toggleDone,
              workspace: inspecting === "workspace",
            })
          : createStatusBoard({
              ...options,
              columns: initial.columns,
              initialColumnId: !binding?.specification ? "implementation" : "specification",
            });
      let shown = initial;
      const repaint = () => {
        if (!snapshot || snapshot.id !== initial.id || snapshot.title !== initial.title) {
          renders.delete(repaint);
          done(undefined);
        } else if (snapshot !== shown) {
          shown = snapshot;
          if ("setPlan" in panel) {
            panel.setPlan(snapshot.implementation);
          } else {
            panel.setColumns(snapshot.columns);
          }
        }
      };
      renders.add(repaint);

      return {
        ...panel,
        handleMouse(event) {
          return paneMouse(event, (delta) => {
            panel.handleInput(delta < 0 ? "k" : "j");
          });
        },
        render(width) {
          const [title, ...body] = panel.render(Math.max(0, width - 4));

          return framePaneRows({
            title,
            body,
            width,
            border: (line) => theme.fg("border", line),
          })
            .slice(0, height())
            .map((line) => surface(theme, line, width));
        },
        dispose() {
          renders.delete(repaint);
        },
      };
    };
    const finish = () => {
      inspecting = undefined;
      render();
    };
    if (inspecting === "workspace") {
      const opened =
        column === "implementation"
          ? showWorkspaceDrawer(
              ctx.ui,
              create,
              (visible) => {
                drawerVisible = visible;
                render();
              },
              keybindings.workspace,
            )
          : showWorkspace(ctx, undefined, create, keybindings.workspace);
      void opened.finally(finish).catch((error: unknown) => {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
      });
      return;
    }

    try {
      await ctx.ui.custom<undefined>((tui, theme, _keys, done) =>
        create(tui, theme, done, () => attachedPaneHeight(tui.terminal.rows)),
      );
    } finally {
      finish();
    }
  }

  const toggle = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) {
      return;
    }

    refresh(ctx);
    if (!snapshot) {
      return;
    }

    resizeStatus();
  };
  const openWorkers = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI || inspecting !== undefined) {
      return;
    }

    refresh(ctx);
    const request = !binding ? undefined : implementationRead(binding);
    if (!request || request.key !== workerKey || !layoutTui) {
      ctx.ui.notify("Worker assignments are available after plan approval.", "info");
      return;
    }

    const report = (error: unknown) => {
      if (workerKey === request.key) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
      }
    };
    await workerPane.open(
      ctx.ui,
      {
        inspect: (row) => {
          openTasks?.(ctx, row.beadId, request.authority).catch(report);
        },
        focusPane: (row, signal) =>
          focusTaskPane(request.authority, row.beadId, row.attemptId, signal),
        onError: report,
      },
      keybindings,
    );
  };
  pi.registerCommand("workers", {
    description: "Browse worker assignments and inspect their tasks",
    handler: (_argument, ctx) => openWorkers(ctx),
  });
  const pickPane = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI || inspecting !== undefined) {
      return;
    }

    const choice = await pickLeadPane(
      ctx,
      !openTasks ? ["workers", "status"] : ["workers", "tasks", "status"],
      keybindings,
    );
    if (choice === "workers") {
      await openWorkers(ctx);
    }

    if (choice === "tasks") {
      await openTasks?.(ctx);
    }

    if (choice === "status") {
      toggle(ctx);
    }
  };
  pi.registerCommand("panes", {
    description: "Choose a Studio pane",
    handler: (_argument, ctx) => pickPane(ctx),
  });
  for (const key of keybindings.lead.openPicker) {
    pi.registerShortcut(key, {
      description: "Choose a Studio pane",
      handler: pickPane,
    });
  }
  for (const key of keybindings.lead.openWorkers) {
    pi.registerShortcut(key, {
      description: "Open worker assignments",
      handler: openWorkers,
    });
  }
  if (openTasks) {
    for (const key of keybindings.lead.openTasks) {
      pi.registerShortcut(key, {
        description: "Open the task browser",
        handler: (ctx) => openTasks(ctx),
      });
    }
  }

  for (const key of keybindings.lead.toggleStatus) {
    pi.registerShortcut(key, {
      description: "Toggle lead status",
      handler: toggle,
    });
  }
  pi.registerCommand("morris-status", {
    description:
      "Toggle lead status, use min or max to resize, inspect for evidence, or spec to read the full specification",
    async handler(argument, ctx) {
      const action = argument.trim();
      if (action === "spec") {
        await viewSpecification(ctx);
        return;
      }

      if (action === "inspect") {
        await inspect(ctx);
        return;
      }

      if (action.length === 0) {
        toggle(ctx);
        return;
      }

      if (action !== "min" && action !== "max") {
        throw new Error("Use /morris-status min, max, inspect, or spec");
      }

      refresh(ctx);
      resizeStatus(action === "max");
    },
  });

  function open(ctx: ExtensionContext) {
    refresh(ctx);
    if (snapshot) {
      resizeStatus(true);
    }
  }

  return {
    reservedColumns,
    workerProfile: () => workerProfile,
    setWorkerProfile: (profile: ImplementationSource["workerProfile"]) => {
      workerProfile = profile;
      if (binding) {
        project();
      }
    },
    refresh,
    refreshProgress: () => {
      watch.refresh();
    },
    inspect,
    open,
    setDecisionActive(active: boolean) {
      decisionActive = active;
      render();
    },
  };
}
