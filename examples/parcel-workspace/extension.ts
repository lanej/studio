import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { dashboard, type Metric } from "./dashboard.ts";
import type { WorkspaceHost } from "../../indie/lead/extensions/workspace.ts";

export default function parcelWorkspace(pi: ExtensionAPI) {
  let workspace: WorkspaceHost | undefined;
  pi.events.on("indie:workspace", (host) => {
    workspace = host as WorkspaceHost;
  });
  async function show(
    metric: Metric,
    signal?: AbortSignal,
    source?: "command",
  ) {
    const host = workspace;
    if (!host) {
      throw new Error("Install Indie with visual workspace support.");
    }
    const revision = host.revision(source);
    const buffers = await Promise.all(
      (["total", "per_prospect"] as const).map(async (id) => {
        const view = await dashboard(id);
        return [
          id,
          {
            title: "Parcel study   /   " + view.title,
            label: id === "total" ? "Totals" : view.title,
            summary: view.summary,
            png: view.png.toString("base64"),
            short: view.short.toString("base64"),
          },
        ] as const;
      }),
    );
    signal?.throwIfAborted();
    const views = new Map(buffers);
    host.update(metric, views, revision, source);
    return views.get(metric)!;
  }
  pi.registerCommand("parcel", {
    description: "Show or hide sample cohorts",
    async handler() {
      if (!workspace?.toggle()) {
        await show("total", undefined, "command");
      }
    },
  });
  pi.registerTool({
    name: "parcel_dashboard",
    label: "Parcel dashboard",
    description:
      "Show a built-in modeled parcel coordination metric for two sample cohorts. Use workspace for layout.",
    parameters: Type.Object({
      metric: Type.Union([Type.Literal("total"), Type.Literal("per_prospect")]),
    }),
    renderCall(args, theme) {
      return new Text(
        theme.fg("toolTitle", "Parcel dashboard · " + args.metric),
        0,
        0,
      );
    },
    async execute(_id, args, signal) {
      const view = await show(args.metric, signal);
      return { content: [{ type: "text", text: view.summary }], details: {} };
    },
  });
}
