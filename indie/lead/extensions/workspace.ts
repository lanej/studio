import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, isKeyRelease, matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { selectorText } from "@lanej/pi-components";
import { previewSvg } from "../../diagram/svg-preview.ts";
import { svgLimit } from "../../diagram/svg-artifact.ts";
import { latestVisualization } from "../../diagram/svg-tool.ts";
import type { View } from "../../visual-workspace/layout.ts";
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
  selected,
  type Action,
} from "../../visual-workspace/workspace.ts";

const key = "indie-workspace";

type Views = Map<string, View>;

const clean = (s: string) => selectorText(s).replace(/\s+/gu, " ").trim();

export interface WorkspaceHost {
  revision(): number;
  update(id: string, views: ReadonlyMap<string, View>, expected: number): void;
  toggle(): boolean;
}

export function registerWorkspace(
  pi: ExtensionAPI,
  shortcuts: boolean,
  inPlanning: (ctx: ExtensionContext) => boolean,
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
  const cache: Views = new Map();
  let observed = 0;
  let navigating = false;
  let prefix = "";
  let notice = "";
  let remove: (() => void) | undefined;
  let generation = 0;

  pi.on("session_start", (_event, ctx) => {
    shortcuts = shortcuts || pi.getFlag("indie-pane-navigation") === true;
    const host: WorkspaceHost = {
      update(id, views, expected) {
        if (expected !== state.revision) {
          throw new Error("Workspace changed. Inspect before retrying.");
        }

        for (const [name, view] of views) {
          if (!cache.has(name)) {
            put(name, view, state.revision);
          }
        }
        const selectedView = views.get(id);
        if (!selectedView) {
          throw new Error("Unknown view.");
        }

        put(id, selectedView, state.revision, "show");
        observed = state.revision;
        paint(ctx, cache);
      },
      revision: () => state.revision,
      toggle() {
        if (cache.size === 0) {
          return false;
        }

        state = change(state, { op: "toggle_visibility" }, state.revision);
        paint(ctx, cache);
        return true;
      },
    };
    pi.events.emit("indie:workspace", host);
    detachNavigation?.();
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
      if (isKeyRelease(data)) {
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
          paint(ctx, cache);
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
            if (token === epoch && state === snapshot) {
              await new Zellij(session).moveFocusAtEdge(
                edge,
                () => token === epoch && state === snapshot,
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

  function paint(ctx: ExtensionContext, views: Views) {
    if (!ctx.hasUI) {
      return;
    }

    if (state.hidden) {
      leave();
      ctx.ui.setWidget(key, undefined);
      return;
    }

    if (!remove) {
      listen(ctx, views);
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
      const frame = compose(tui, layout(tab), {
        header,
        footer,
        views,
        title,
        enabled: () => pi.getSettings().terminal?.showImages !== false,
      });
      hasLayout = frame?.available ?? (() => false);

      return {
        render: (width: number) => (frame?.available() === true ? [] : compact(width)),
        invalidate() {},
        dispose() {
          frame?.dispose();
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

  function listen(ctx: ExtensionContext, views: Views) {
    remove = ctx.ui.onTerminalInput((data) => {
      if (isKeyRelease(data)) {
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

      paint(ctx, views);
      return { consume: true };
    });
  }

  function reset(ctx: ExtensionContext) {
    generation++;
    epoch++;
    pending = false;
    leave();
    state = initial("");
    observed = 0;
    if (cache.size > 0 && ctx.hasUI) {
      ctx.ui.setWidget(key, undefined);
    }

    cache.clear();
  }

  pi.on("session_tree", (_event, ctx) => {
    reset(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    detachNavigation?.();
    detachNavigation = undefined;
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

  function put(id: string, view: View, expected: number, placement?: "split" | "new_tab" | "show") {
    if (expected !== state.revision) {
      throw new Error("Workspace changed. Inspect before retrying.");
    }

    if (!cache.has(id) && cache.size >= 9) {
      throw new Error("Nine buffers open. Update an existing ID.");
    }

    if (cache.size === 0) {
      state = initial(id);
      state.revision = expected + 1;
    } else if (placement !== undefined || !cache.has(id)) {
      state = change(state, { op: placement ?? "show", metric: id }, expected);
    } else {
      state = { ...state, revision: expected + 1 };
    }

    cache.set(id, view);
  }

  pi.registerCommand("workspace", {
    description: "Navigate visual panes, pin latest inline image, show or hide",
    async handler(args, ctx) {
      const command = args.trim();
      const revision = state.revision;
      const session = generation;
      try {
        if (command === "hide") {
          if (cache.size > 0 && !state.hidden) {
            state = change(state, { op: "toggle_visibility" }, revision);
          }

          if (cache.size > 0) {
            paint(ctx, cache);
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

          put(
            "latest",
            { title: "Latest visualization", summary: clean(saved.summary), png: saved.png },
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
        paint(ctx, cache);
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
      "Manage shared visual tabs and panes alongside chat. put requires id, title, summary and a complete static SVG (themed classes fill1–6, line1–6, grid, omit colors and background). Reuse id to update in place, or use a new id with placement split or new_tab. show/split/new_tab take a saved buffer id. arrange sets chat edge and chartPercent. focus or move by direction. select_tab takes tab ID. Inspect after conflicting edits. Close only on request.",
    promptGuidelines: [
      "Use workspace put for dashboards, persistent visuals and side-by-side comparisons. Follow up in the same buffer unless asked otherwise. Use show_insight for one-off inline findings. Respect text-only requests.",
    ],
    parameters: Type.Object(
      {
        op: Type.Enum([...operations, "put"]),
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
      const { op, id } = args;
      if (op === "put") {
        const title = clean(args.title ?? "");
        const summary = clean(args.summary ?? "");
        if (id === undefined || title === "" || summary === "" || args.svg === undefined) {
          throw new Error("Supply id, title, summary and svg.");
        }

        const png = await previewSvg(args.svg, signal);
        signal?.throwIfAborted();
        if (session !== generation) {
          throw new Error("Session changed.");
        }

        put(id, { title, summary, png }, expected, args.placement);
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
        paint(ctx, cache);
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
