import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Image, Text, getCapabilities, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { dashboard } from "./dashboard.ts";

export default function parcelWorkspace(pi: ExtensionAPI) {
  let current: Awaited<ReturnType<typeof dashboard>> | undefined;
  let revision = 0;
  let visible = false;
  let hidden = false;
  const key = "parcel-workspace";
  function mount(ctx: ExtensionContext) {
    const view = current;
    if (!view || !ctx.hasUI) return;
    visible = true;
    ctx.ui.setWidget(key, (tui, theme) => {
      const widthOf = (cols: number) =>
        cols >= 108 &&
        tui.terminal.rows >= 22 &&
        getCapabilities().images &&
        pi.getSettings().terminal?.showImages !== false
          ? Math.min(64, Math.floor(cols * 0.48))
          : 0;
      const label = theme.fg("accent", "  Parcel study   /   " + view.title);
      const makeImage = () =>
        new Image(
          view.png.toString("base64"),
          "image/png",
          { fallbackColor: (text) => text },
          { maxWidthCells: "auto", maxHeightCells: Math.max(1, tui.terminal.rows - 3) },
        );
      let height = tui.terminal.rows;
      let image = makeImage();
      const compact = (width: number) => [truncateToWidth(label, width), truncateToWidth("  " + view.summary, width)];
      tui.setRightColumn?.(
        {
          invalidate() {
            image.invalidate();
          },
          render(width) {
            if (height !== tui.terminal.rows) {
              height = tui.terminal.rows;
              image = makeImage();
            }
            const lines = image.render(width);
            if (lines.length + 3 > tui.terminal.rows) return compact(width);
            return [label, "", ...lines, theme.fg("muted", "  /parcel  hide dashboard")];
          },
        },
        widthOf,
      );
      return {
        render: (width: number) => (tui.setRightColumn && widthOf(tui.terminal.columns) ? [] : compact(width)),
        invalidate() {},
        dispose() {
          tui.setRightColumn?.(undefined);
        },
      };
    });
  }
  function reset(ctx: ExtensionContext) {
    revision++;
    current = undefined;
    hidden = false;
    if (visible) ctx.ui.setWidget(key, undefined);
    visible = false;
  }
  pi.on("session_tree", (_event, ctx) => reset(ctx));
  pi.on("session_shutdown", (_event, ctx) => reset(ctx));
  pi.registerCommand("parcel", {
    description: "Hide or restore the parcel dashboard",
    handler: async (_args, ctx) => {
      if (visible) {
        ctx.ui.setWidget(key, undefined);
        visible = false;
        hidden = true;
        return;
      }
      hidden = false;
      if (!current) {
        const id = ++revision;
        const initial = await dashboard("total");
        if (id !== revision) return;
        current = initial;
      }
      mount(ctx);
    },
  });
  pi.registerTool({
    name: "parcel_dashboard",
    label: "Parcel dashboard",
    description:
      "Show or update the parcel coordination dashboard beside the conversation. Use for parcel routing comparisons and follow-ups. The built-in illustrative study compares 900 prospects shipping 400 labels/month with 100 shipping 4,000. Returns 36-month routing contribution in USD before launch costs.",
    promptGuidelines: [
      "Use parcel_dashboard for the example parcel coordination study, including follow-up changes to the metric. Summarize the finding in one sentence.",
    ],
    parameters: Type.Object(
      { metric: Type.Union([Type.Literal("total"), Type.Literal("per_prospect")]) },
      { additionalProperties: false },
    ),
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
      const request = ++revision;
      const next = await dashboard(args.metric);
      signal?.throwIfAborted();
      if (request !== revision) throw new Error("A newer request replaced this view.");
      current = next;
      if (!hidden) mount(ctx);
      return { content: [{ type: "text", text: next.title + " · " + next.summary }], details: { metric: args.metric } };
    },
  });
}
