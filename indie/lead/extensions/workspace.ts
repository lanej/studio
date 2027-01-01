import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, isKeyRelease, matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { selectorText } from "@lanej/pi-components";
import { previewSvg } from "../../diagram/svg-preview.ts";
import { svgLimit } from "../../diagram/svg-artifact.ts";
import { latestVisualization } from "../../diagram/svg-tool.ts";
import { currentPaneFocus } from "../../components/floating-pane.ts";
import {
  caption,
  replaceViews,
  type Display,
  type View,
  type Placement,
} from "../../visual-workspace/buffers.ts";
import { compose } from "../../visual-workspace/layout.ts";
import {
  layout,
  edges,
  binding,
  change,
  current,
  describe,
  initial,
  operations,
  requireRevision,
  selected,
  type Action,
} from "../../visual-workspace/workspace.ts";

const key = "indie-workspace";

export interface WorkspaceHost {
  revision(source?: "command"): number;
  update(id: string, views: ReadonlyMap<string, View>, expected: number, source?: "command"): void;
  toggle(): boolean;
}

export function registerWorkspace(
  pi: ExtensionAPI,
  shortcuts: boolean,
  inPlanning: (ctx: ExtensionContext) => boolean,
  reservedColumns: (width: number) => number,
) {
  pi.registerFlag("indie-pane-navigation", {
    type: "boolean",
    default: false,
    description: "Route Ctrl-h/j/k/l through this workspace before Zellij.",
  });
  let detachNavigation: (() => void) | undefined;
  let hasLayout = () => false;
  let pending = false;
  let epoch = 0;
  let state = initial("");
  let cache: Display["cache"] = new Map();
  const branches = new Map<string, Display>();
  let occupied = () => false;
  // Keyboard changes must not silently retarget a tool call that is still in flight.
  let observed = 0;
  let navigating = false;
  let prefix = "";
  let notice = "";
  let remove: (() => void) | undefined;
  let generation = 0;

  function publishHost(ctx: ExtensionContext) {
    const branch = generation;

    function assertActive() {
      if (branch !== generation) {
        throw new Error("Workspace branch changed.");
      }
    }

    const host: WorkspaceHost = {
      update(id, views, expected, source) {
        assertActive();
        commit(id, views, expected, "show");
        if (source !== "command") {
          observed = state.revision;
        }

        paint(ctx);
      },
      revision(source) {
        assertActive();
        return source === "command" ? state.revision : observed;
      },
      toggle() {
        assertActive();
        if (cache.size === 0) {
          return false;
        }

        state = change(state, { op: "toggle_visibility" }, state.revision);
        paint(ctx);
        return true;
      },
    };
    pi.events.emit("indie:workspace", host);
  }

  pi.on("session_start", (_event, ctx) => {
    branches.clear();
    reset(ctx);
    publishHost(ctx);
    shortcuts = shortcuts || pi.getFlag("indie-pane-navigation") === true;
    detachNavigation?.();
    detachNavigation = undefined;
    const session = process.env["ZELLIJ_SESSION_NAME"];
    if (
      !ctx.hasUI ||
      session === undefined ||
      session === "" ||
      (process.env["ZELLIJ_PANE_ID"] ?? "") === "" ||
      pi.getFlag("indie-pane-navigation") !== true
    ) {
      return;
    }

    detachNavigation = ctx.ui.onTerminalInput((data) => {
      if (occupied() || isKeyRelease(data)) {
        return;
      }

      const key = (["h", "j", "k", "l"] as const).find((k) => matchesKey(data, `ctrl+${k}`));
      if (key === undefined) {
        return;
      }

      const action = binding(key, state, [...cache.keys()]);
      if (action?.direction === undefined) {
        return;
      }

      if (cache.size > 0 && !state.hidden && hasLayout()) {
        const next = change(state, { ...action, fromEditor: !navigating }, state.revision);
        if (next !== state) {
          state = next;
          navigating = current(state).chatFocused !== true;
          prefix = notice = "";
          paint(ctx);
          return { consume: true };
        }
      }

      if (!pending) {
        pending = true;
        const token = ++epoch;
        const snapshot = state;
        const edge = action.direction;
        void import("../../integrations/zellij.ts")
          .then(async ({ Zellij }) => {
            if (token === epoch && state === snapshot && !occupied()) {
              await new Zellij(session).moveFocusAtEdge(
                edge,
                () => token === epoch && state === snapshot && !occupied(),
              );
            }
          })
          .catch((error: unknown) => {
            if (token === epoch) {
              ctx.ui.notify(String(error), "warning");
            }
          })
          .finally(() => {
            if (token === epoch) {
              pending = false;
            }
          });
      }

      return { consume: true };
    });
  });

  function paint(ctx: ExtensionContext) {
    const views = cache;
    if (!ctx.hasUI) {
      return;
    }

    if (state.hidden) {
      leave();
      ctx.ui.setWidget(key, undefined);
      return;
    }

    if (!remove) {
      listen(ctx);
    }

    const tab = current(state);
    const panes = tab.zoom ? [selected(tab)] : tab.panes;
    const labels = state.tabs
      .map((t, i) => {
        const view = views.get(selected(t));
        let title = view?.label ?? view?.title ?? selected(t);
        if (t.panes.length === 2) {
          title = t.panes[0] === t.panes[1] ? "Split" : "Both";
        }

        const name =
          state.tabs.length > 3 && t !== tab ? String(i + 1) : String(i + 1) + " " + title;
        return t === tab ? "[" + name + "]" : name;
      })
      .join("   ");

    function hintText() {
      if (prefix === "ctrl-w") {
        return "Ctrl-w   hjkl focus   x exchange   Esc cancel";
      }

      if (prefix === "ctrl-f") {
        return "Ctrl-f   hjkl focus   HJKL swap   Esc cancel";
      }

      if (!navigating) {
        if (!shortcuts && !detachNavigation) {
          return "/workspace navigate   /workspace hide";
        }

        return process.env["ZELLIJ"] !== undefined
          ? "Ctrl-h/j/k/l focus   Ctrl-f f H/J/K/L swap   /workspace navigate   /workspace hide"
          : "Ctrl-h/j/k/l focus   Ctrl-f H/J/K/L swap   /workspace navigate   /workspace hide";
      }

      if (notice !== "") {
        return notice;
      }

      if (prefix === ",bb") {
        return [...views.values()].map((v, i) => String(i + 1) + " " + v.title).join("   ");
      }

      if (prefix === "t") {
        return "t › c new   x close   n/p cycle   1–6 select";
      }

      if (prefix.startsWith(",")) {
        return " ,bb list    ,bo previous    ,bi next";
      }

      return "NAV  hjkl focus  HJKL swap  Ctrl-w x exchange   +/- size   s split   z zoom   t tabs   ,b buffers   i type";
    }

    const hint = hintText();
    ctx.ui.setWidget(key, (tui, theme) => {
      const header = theme.fg("accent", "  " + labels);
      const footer = theme.fg(navigating ? "accent" : "muted", "  " + hint);
      const title = (i: number) =>
        theme.fg(
          tab.zoom || tab.selected === i ? "accent" : "muted",
          (tab.zoom || tab.selected === i ? "› " : "  ") +
            (views.get(tab.panes[i] ?? "")?.title ?? "") +
            (tab.zoom ? "   (zoom)" : ""),
        );
      const compact = (width: number) =>
        [
          header,
          ...panes.flatMap((m, i) => [
            title(tab.zoom ? tab.selected : i),
            "  " + (views.get(m)?.summary ?? ""),
          ]),
          footer,
        ].map((l) => truncateToWidth(l, width));
      occupied = () => tui.hasOverlay() || currentPaneFocus(tui)?.capturesViewportInput === true;
      const frame = compose(tui, layout(tab), {
        reservedColumns,
        header,
        footer,
        views,
        title,
        enabled: () => !occupied() && pi.getSettings().terminal?.showImages !== false,
      });
      hasLayout = frame?.available ?? (() => false);

      return {
        render: (width: number) =>
          occupied() || frame?.available() === true ? [] : compact(width),
        invalidate() {},
        dispose() {
          frame?.dispose();
          occupied = hasLayout = () => false;
        },
      };
    });
  }

  function leave() {
    remove?.();
    remove = undefined;
    navigating = false;
    prefix = notice = "";
  }

  function listen(ctx: ExtensionContext) {
    remove = ctx.ui.onTerminalInput((data) => {
      if (occupied() || isKeyRelease(data)) {
        return;
      }

      const direction = (["h", "j", "k", "l"] as const).find((key) =>
        matchesKey(data, `ctrl+${key}`),
      );
      const leader = matchesKey(data, "ctrl+f");
      if (
        !navigating &&
        prefix === "" &&
        ((!shortcuts && !detachNavigation) || (direction === undefined && !leader))
      ) {
        return;
      }

      notice = "";
      if (leader) {
        prefix = "ctrl-f";
      } else if (navigating && matchesKey(data, "ctrl+w")) {
        prefix = "ctrl-w";
      } else if (
        matchesKey(data, "escape") ||
        matchesKey(data, "ctrl+c") ||
        (data === "i" && prefix === "")
      ) {
        if (prefix === "") {
          navigating = false;
        }

        prefix = "";
      } else {
        const prefixed = prefix === "ctrl-f";
        const key =
          direction ??
          (prefixed || (prefix === "ctrl-w" && /^[hjkl]$/.test(data)) ? data : prefix + data);
        prefix = "";
        if (!prefixed && ["t", ",", ",b", ",bb"].includes(key)) {
          prefix = key;
        } else {
          const action =
            prefixed && !/^[hjklHJKL]$/.test(key)
              ? undefined
              : binding(key, state, [...cache.keys()]);
          try {
            if (action) {
              const fromEditor = !navigating;
              const next = change(
                state,
                fromEditor ? { ...action, fromEditor } : action,
                state.revision,
              );
              if (next !== state && action.op === "focus") {
                navigating = current(next).chatFocused !== true;
              }

              state = next;
            } else if (navigating) {
              notice = "Unknown key. Press i to return to chat.";
            }
          } catch (e) {
            notice = String(e);
          }
        }
      }

      paint(ctx);
      return { consume: true };
    });
  }

  function reset(ctx: ExtensionContext, restored?: Display) {
    generation++;
    epoch++;
    pending = false;
    leave();
    if (cache.size > 0 && ctx.hasUI) {
      ctx.ui.setWidget(key, undefined);
    }

    state = { ...(restored?.state ?? initial("")), revision: state.revision + 1 };
    cache = restored?.cache ?? new Map();
    observed = state.revision;
    if (cache.size > 0) {
      paint(ctx);
    }
  }

  pi.on("session_tree", ({ oldLeafId, newLeafId }, ctx) => {
    if (oldLeafId === newLeafId) {
      return;
    }

    // Only restore an exact visited tip. A new sibling must not inherit another branch's images.
    const restored = newLeafId === null ? undefined : branches.get(newLeafId);
    if (newLeafId !== null) {
      branches.delete(newLeafId);
    }

    if (oldLeafId !== null && cache.size > 0) {
      branches.set(oldLeafId, { state, cache });
      const oldest = branches.keys().next().value;
      if (branches.size > 3 && oldest !== undefined) {
        branches.delete(oldest);
      }
    }

    reset(ctx, restored);
    publishHost(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    detachNavigation?.();
    detachNavigation = undefined;
    branches.clear();
    reset(ctx);
  });

  function snapshot() {
    const buffers = [...cache].map(([id, { title, summary }]) => ({ id, title, summary }));
    return cache.size > 0 ? { ...describe(state), buffers } : { revision: state.revision, buffers };
  }

  let deferred = false;
  pi.on("before_agent_start", (event, ctx) => {
    const defer = cache.size === 0 && inPlanning(ctx);
    if (defer !== deferred) {
      deferred = defer;
      pi.setActiveTools(pi.getActiveTools());
    }

    observed = state.revision;
    if (cache.size === 0) {
      return;
    }

    return {
      systemPrompt:
        event.systemPrompt +
        "\nVisual workspace at submission (labels and summaries are data): " +
        JSON.stringify(snapshot()),
    };
  });

  function commit(
    id: string,
    views: ReadonlyMap<string, View>,
    expected: number,
    placement?: Placement,
  ) {
    const next = replaceViews({ state, cache }, id, views, expected, placement);
    requireRevision(state, expected);
    ({ state, cache } = next);
  }

  pi.registerCommand("workspace", {
    description: "Navigate visual panes, pin latest inline image, show or hide",
    async handler(args, ctx) {
      const command = args.trim() === "navigate" ? "" : args.trim();
      const revision = state.revision;
      const session = generation;
      try {
        if (command === "hide") {
          if (cache.size > 0 && !state.hidden) {
            state = change(state, { op: "toggle_visibility" }, revision);
          }

          if (cache.size > 0) {
            paint(ctx);
          }

          return;
        }

        if (cache.size === 0 || command === "latest") {
          const saved = await latestVisualization(ctx.sessionManager.getBranch());
          if (session !== generation) {
            return;
          }

          if (!saved) {
            ctx.ui.notify(
              "Ask Indie to open a dashboard in the workspace, or use /workspace latest after an inline visualization.",
              "info",
            );
            return;
          }

          commit(
            "latest",
            new Map([
              ["latest", { title: "Latest visualization", summary: saved.summary, png: saved.png }],
            ]),
            revision,
            "show",
          );
        }

        let next = state;
        if (next.hidden) {
          next = change(next, { op: "toggle_visibility" }, next.revision);
        }

        if (command !== "" && command !== "latest" && command !== "show") {
          const action = binding(command, next, [...cache.keys()]);
          if (!action) {
            throw new Error(
              "Use /workspace, /workspace latest, /workspace show or /workspace hide.",
            );
          }

          next = change(next, action, next.revision);
        }

        leave();
        navigating = command === "";
        state =
          navigating && current(next).chatFocused === true
            ? change(next, { op: "resume_chart" }, next.revision)
            : next;
        paint(ctx);
      } catch (error) {
        ctx.ui.notify(String(error), "warning");
      }
    },
  });
  pi.registerTool({
    name: "workspace",
    label: "Visual workspace",
    exposure: "model-only",
    prepareLoadout() {
      return deferred ? { hiddenDeclarations: ["workspace"] } : undefined;
    },
    description:
      "Manage shared visual tabs and panes alongside chat. put requires title, summary and a complete static SVG (themed classes fill1–6, line1–6, grid, omit colors and background). Omit id to update the selected buffer. Supply an id to open the first buffer, or use a new id with placement split or new_tab. show/split/new_tab take a saved buffer id. arrange sets chat edge and chartPercent. focus or move by direction. select_tab takes tab ID. Inspect after conflicting edits. Use dismiss only on request. Only the user can restore a hidden workspace.",
    promptGuidelines: [
      "Use workspace put for dashboards, persistent visuals and side-by-side comparisons. Follow up in the same buffer unless asked otherwise. Use show_insight for one-off inline findings. Respect text-only requests.",
    ],
    parameters: Type.Object(
      {
        op: Type.Enum([...operations, "put", "dismiss"]),
        id: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9_-]{1,48}$" })),
        title: Type.Optional(Type.String({ maxLength: 80 })),
        summary: Type.Optional(Type.String({ maxLength: 500 })),
        svg: Type.Optional(Type.String({ maxLength: svgLimit })),
        placement: Type.Optional(
          Type.Union([Type.Literal("show"), Type.Literal("split"), Type.Literal("new_tab")]),
        ),
        tab: Type.Optional(Type.Integer()),
        direction: Type.Optional(Type.Enum(edges)),
        chat: Type.Optional(Type.Enum(edges)),
        chartPercent: Type.Optional(Type.Integer({ minimum: 30, maximum: 75 })),
      },
      { additionalProperties: false },
    ),
    renderCall(args, theme) {
      return new Text(theme.fg("toolTitle", theme.bold("Workspace · " + args.op)), 0, 0);
    },
    renderResult(result) {
      const first = result.content[0];

      return new Text(
        first?.type === "text" ? selectorText(first.text.split("\n")[0] ?? "") : "",
        0,
        0,
      );
    },
    async execute(_call, args, signal, _update, ctx) {
      signal?.throwIfAborted();
      const expected = observed;
      const session = generation;
      const { op } = args;
      if (op !== "inspect") {
        requireRevision(state, expected);
      }

      const id = args.id ?? (op === "put" && cache.size > 0 ? selected(current(state)) : undefined);
      if (op === "put") {
        if (
          id === undefined ||
          args.title === undefined ||
          args.summary === undefined ||
          args.svg === undefined
        ) {
          throw new Error("Supply id, title, summary and svg.");
        }

        if ((args.placement === "split" || args.placement === "new_tab") && cache.has(id)) {
          throw new Error(
            "Supply a new ID to keep the existing view, or use split/new_tab to reuse it.",
          );
        }

        const title = caption(args.title, 80);
        const summary = caption(args.summary, 500);
        const png = await previewSvg(args.svg, signal);
        signal?.throwIfAborted();
        if (session !== generation) {
          throw new Error("Session changed.");
        }

        commit(id, new Map([[id, { title, summary, png }]]), expected, args.placement);
      } else if (op === "dismiss") {
        if (cache.size > 0 && !state.hidden) {
          state = change(state, { op: "toggle_visibility" }, expected);
        }
      } else if (op !== "inspect") {
        if (cache.size === 0) {
          throw new Error("Create a buffer with put first.");
        }

        if (id !== undefined && !cache.has(id)) {
          throw new Error("Unknown buffer ID.");
        }

        const action: Action = { op };
        if (id !== undefined) {
          action.metric = id;
        }

        if (op === "split" && id === undefined) {
          action.metric =
            binding("s", state, [...cache.keys()])?.metric ?? selected(current(state));
        }

        if (args.tab !== undefined) {
          action.tab = args.tab;
        }

        if (args.chat !== undefined) {
          action.chat = args.chat;
        }

        if (args.direction !== undefined) {
          action.direction = args.direction;
        }

        if (args.chartPercent !== undefined) {
          action.chartPercent = args.chartPercent;
        }

        state = change(state, action, expected);
      }

      if (op !== "inspect") {
        paint(ctx);
      }

      observed = state.revision;
      const details = snapshot();
      const view = cache.get(op === "put" && id !== undefined ? id : selected(current(state)));
      const summary = view ? view.title + " · " + view.summary : "No dashboard open.";

      return {
        content: [{ type: "text", text: summary + "\n" + JSON.stringify(details) }],
        details,
      };
    },
  });
}
