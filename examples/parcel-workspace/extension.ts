import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, isKeyRelease, matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { dashboard, type Metric } from "./dashboard.ts";
import { compose } from "./layout.ts";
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
} from "./workspace.ts";

const metric = Type.Union([Type.Literal("total"), Type.Literal("per_prospect")]);
const key = "parcel-workspace";
type Views = Record<Metric, Awaited<ReturnType<typeof dashboard>>>;

export default function parcelWorkspace(pi: ExtensionAPI) {
  pi.registerFlag("indie-pane-navigation", {
    type: "boolean",
    default: false,
    description: "Route Ctrl-h/j/k/l through this workspace before Zellij.",
  });
  let detachNavigation: (() => void) | undefined;
  let hasLayout = () => false;
  let pending = false;
  let epoch = 0;
  let state = initial();
  let cache: Views | undefined;
  let observed = 0;
  let navigating = false;
  let prefix = "";
  let notice = "";
  let remove: (() => void) | undefined;
  let generation = 0;

  pi.on("session_start", (_event, ctx) => {
    detachNavigation?.();
    const session = process.env["ZELLIJ_SESSION_NAME"];
    if (!ctx.hasUI || !session || !process.env["ZELLIJ_PANE_ID"] || pi.getFlag("indie-pane-navigation") !== true) {
      return;
    }
    detachNavigation = ctx.ui.onTerminalInput((data) => {
      if (isKeyRelease(data)) return;
      const key = (["h", "j", "k", "l"] as const).find((k) => matchesKey(data, `ctrl+${k}`));
      if (!key) return;
      const action = binding(key, state);
      if (!action?.direction) return;
      if (cache && !state.hidden && hasLayout()) {
        const next = change(state, { ...action, fromEditor: !navigating }, state.revision);
        if (next !== state) {
          state = next;
          navigating = !current(state).chatFocused;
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
        void import("../../indie/integrations/zellij.ts")
          .then(async ({ Zellij }) => {
            if (token === epoch && state === snapshot) {
              await new Zellij(session).moveFocusAtEdge(edge, () => token === epoch && state === snapshot);
            }
          })
          .catch((error: unknown) => {
            if (token === epoch) ctx.ui.notify(String(error), "warning");
          })
          .finally(() => {
            if (token === epoch) pending = false;
          });
      }
      return { consume: true };
    });
  });

  function paint(ctx: ExtensionContext, views: Views) {
    if (!ctx.hasUI) return;
    if (state.hidden) {
      leave();
      ctx.ui.setWidget(key, undefined);
      return;
    }
    if (!remove) listen(ctx, views);
    const tab = current(state);
    const panes = tab.zoom ? [selected(tab)] : tab.panes;
    const labels = state.tabs
      .map((t, i) => {
        let title = selected(t) === "total" ? "Totals" : "Per prospect";
        if (t.panes.length === 2) title = t.panes[0] === t.panes[1] ? "Split" : "Both";
        const name = state.tabs.length > 3 && t !== tab ? String(i + 1) : i + 1 + " " + title;
        return t === tab ? "[" + name + "]" : name;
      })
      .join("   ");
    function hintText() {
      if (prefix === "ctrl-w") return "Ctrl-w   hjkl focus   x exchange   Esc cancel";
      if (prefix === "ctrl-f") return "Ctrl-f   hjkl focus   HJKL swap   Esc cancel";
      if (!navigating) {
        return process.env["ZELLIJ"]
          ? "Ctrl-h/j/k/l focus   Ctrl-f f H/J/K/L swap   /workspace navigate   /parcel hide"
          : "Ctrl-h/j/k/l focus   Ctrl-f H/J/K/L swap   /workspace navigate   /parcel hide";
      }
      if (notice) return notice;
      if (prefix === ",bb") return "1 Total contribution    2 Per prospect";
      if (prefix === "t") return "t › c new   x close   n/p cycle   1–6 select";
      if (prefix.startsWith(",")) return " ,bb list    ,bo previous    ,bi next";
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
            "Parcel study   /   " +
            views[tab.panes[i]!].title +
            (tab.zoom ? "   (zoom)" : ""),
        );
      const compact = (width: number) =>
        [header, ...panes.flatMap((m, i) => [title(tab.zoom ? tab.selected : i), "  " + views[m].summary]), footer].map(
          (l) => truncateToWidth(l, width),
        );
      const frame = compose(tui, layout(tab), {
        header,
        footer,
        views,
        title,
        enabled: () => pi.getSettings().terminal?.showImages !== false,
      });
      hasLayout = frame?.available ?? (() => false);
      return {
        render: (width: number) => (frame?.available() ? [] : compact(width)),
        invalidate() {},
        dispose() {
          frame?.dispose();
        },
      };
    });
  }

  function apply(action: Action, ctx: ExtensionContext, views: Views, revision: number) {
    state = change(state, action, revision);
    paint(ctx, views);
  }
  async function load(signal?: AbortSignal) {
    const id = generation;
    const views = cache ?? { total: await dashboard("total"), per_prospect: await dashboard("per_prospect") };
    signal?.throwIfAborted();
    if (id !== generation) throw new Error("Parcel session changed.");
    cache = views;
    return views;
  }
  function leave() {
    remove?.();
    remove = undefined;
    navigating = false;
    prefix = notice = "";
  }
  function listen(ctx: ExtensionContext, views: Views) {
    remove = ctx.ui.onTerminalInput((data) => {
      if (isKeyRelease(data)) return;
      const direction = (["h", "j", "k", "l"] as const).find((key) => matchesKey(data, `ctrl+${key}`));
      const leader = matchesKey(data, "ctrl+f");
      if (!navigating && !prefix && !direction && !leader) return;
      notice = "";
      if (leader) prefix = "ctrl-f";
      else if (navigating && matchesKey(data, "ctrl+w")) prefix = "ctrl-w";
      else if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || (data === "i" && !prefix)) {
        if (!prefix) navigating = false;
        prefix = "";
      } else {
        const prefixed = prefix === "ctrl-f";
        const key = direction ?? (prefixed || (prefix === "ctrl-w" && /^[hjkl]$/.test(data)) ? data : prefix + data);
        prefix = "";
        if (!prefixed && ["t", ",", ",b", ",bb"].includes(key)) prefix = key;
        else {
          const action = prefixed && !/^[hjklHJKL]$/.test(key) ? undefined : binding(key, state);
          try {
            if (action) {
              const fromEditor = !navigating;
              const next = change(state, fromEditor ? { ...action, fromEditor } : action, state.revision);
              if (next !== state && action.op === "focus") navigating = !current(next).chatFocused;
              state = next;
            } else if (navigating) notice = "Unknown key. Press i to return to chat.";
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
    state = initial();
    observed = 0;
    if (cache && ctx.hasUI) ctx.ui.setWidget(key, undefined);
    cache = undefined;
  }
  pi.on("session_tree", (_event, ctx) => reset(ctx));
  pi.on("session_shutdown", (_event, ctx) => {
    detachNavigation?.();
    detachNavigation = undefined;
    reset(ctx);
  });
  pi.on("before_agent_start", (event) => {
    observed = state.revision;
    if (!cache) return;
    return {
      systemPrompt: event.systemPrompt + "\nParcel workspace at submission: " + JSON.stringify(describe(state)),
    };
  });

  pi.registerCommand("parcel", {
    description: "Hide or restore the parcel dashboard",
    handler: async (_, ctx) => {
      const opened = !!cache;
      const views = await load();
      if (opened) apply({ op: "toggle_visibility" }, ctx, views, state.revision);
      else paint(ctx, views);
    },
  });
  pi.registerCommand("workspace", {
    description: "Navigate parcel tabs and panes",
    handler: async (args, ctx) => {
      const views = await load();
      let next = state;
      if (next.hidden) next = change(next, { op: "toggle_visibility" }, next.revision);
      if (args.trim()) {
        const action = binding(args.trim(), next);
        if (!action) throw new Error("Unknown parcel binding.");
        next = change(next, action, next.revision);
      }
      leave();
      state = next;
      navigating = !args.trim();
      if (!navigating) {
        paint(ctx, views);
        return;
      }
      if (current(state).chatFocused) state = change(state, { op: "resume_chart" }, state.revision);
      paint(ctx, views);
    },
  });

  async function run(action: Action, ctx: ExtensionContext, signal: AbortSignal | undefined) {
    const expected = observed;
    if (action.op !== "inspect") {
      const views = await load(signal);
      apply(action, ctx, views, expected);
    }
    observed = state.revision;
    const view = cache?.[selected(current(state))];
    const summary = view ? view.title + " · " + view.summary : "No dashboard open.";
    const details = describe(state);
    return { content: [{ type: "text" as const, text: summary + "\n" + JSON.stringify(details) }], details };
  }
  pi.registerTool({
    name: "parcel_dashboard",
    label: "Parcel dashboard",
    description:
      "Show or replace the selected parcel dashboard pane with a metric. Built-in modeled routing contribution for 900 prospects shipping 400 labels/month and 100 shipping 4,000. USD over 36 months before launch costs.",
    promptGuidelines: [
      "Use parcel_dashboard for the illustrative parcel coordination study. For workspace navigation or comparing two views use parcel_workspace. Summarize briefly.",
    ],
    parameters: Type.Object({ metric }, { additionalProperties: false }),
    renderResult(result) {
      const first = result.content[0];
      return new Text(first?.type === "text" ? (first.text.split("\n")[0] ?? "") : "", 0, 0);
    },
    renderCall(args, theme) {
      return new Text(
        theme.fg(
          "toolTitle",
          theme.bold(args.metric === "per_prospect" ? "Parcel dashboard · per prospect" : "Parcel dashboard · totals"),
        ),
        0,
        0,
      );
    },
    async execute(_id, args, signal, _update, ctx) {
      return run({ op: "show", metric: args.metric }, ctx, signal);
    },
  });
  pi.registerTool({
    name: "parcel_workspace",
    label: "Parcel workspace",
    description:
      "Inspect or change the same parcel tabs and panes as the user. inspect returns current state. focus selects a neighbor by direction. move exchanges the focused pane with that neighbor and follows it. exchange_next swaps with the next window or the previous one at the end. split adds the other metric below and selects it. above/below select first/second chart (left/right in columns). arrange moves the live conversation to chat edge and sets chartPercent of the workspace for charts. With chat at bottom or top, charts appear side by side. With chat left or right, charts stack. To compare both metrics split first if needed. swap exchanges charts. exchange trades the selected chart and conversation positions. A chat edge resets exchanges. new_tab copies the selection or opens metric. select_tab takes tab ID. show replaces the selected pane with metric. zoom toggles the selected pane. Close only on request. On conflict inspect and check intent.",
    parameters: Type.Object(
      {
        op: Type.Union(
          operations.filter((op) => op !== "toggle_visibility" && op !== "resume_chart").map((op) => Type.Literal(op)),
        ),
        metric: Type.Optional(metric),
        tab: Type.Optional(Type.Integer()),
        direction: Type.Optional(Type.Union(edges.map((edge) => Type.Literal(edge)))),
        chat: Type.Optional(Type.Union(edges.map((edge) => Type.Literal(edge)))),
        chartPercent: Type.Optional(Type.Integer({ minimum: 30, maximum: 75 })),
      },
      { additionalProperties: false },
    ),
    renderResult(result) {
      const first = result.content[0];
      return new Text(first?.type === "text" ? (first.text.split("\n")[0] ?? "") : "", 0, 0);
    },
    renderCall(args, theme) {
      return new Text(theme.fg("toolTitle", theme.bold("Parcel workspace · " + args.op)), 0, 0);
    },
    async execute(_id, args, signal, _update, ctx) {
      return run(args, ctx, signal);
    },
  });
}
