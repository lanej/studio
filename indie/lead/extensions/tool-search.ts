import {
  createToolSearchExtension,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { claudeDiagramTool, diagramTool } from "../../diagram/extension.ts";
import { diagramParameters } from "../../diagram/model.ts";
import { admittedDiagramAlias, toolDialect } from "../../model-tools/extension.ts";

export const architectureToolSearch = "search_architecture_tools";
export const claudeArchitectureToolSearch = "SearchArchitectureTools";
const preferenceEntry = "studio:tool-search-diagram";
const supportedApis = new Set(["openai-completions", "openai-responses", "openai-codex-responses"]);
const recordSchema = z.object({ route: z.string(), loaded: z.boolean() });

export function registerLeadToolSearch(
  pi: ExtensionAPI,
  routes: readonly string[],
  inPlanning: (ctx: ExtensionContext) => boolean,
): void {
  registerDialectSearch(pi, routes, inPlanning, architectureToolSearch, diagramTool);
  registerDialectSearch(pi, routes, inPlanning, claudeArchitectureToolSearch, claudeDiagramTool);
}

function registerDialectSearch(
  pi: ExtensionAPI,
  routes: readonly string[],
  inPlanning: (ctx: ExtensionContext) => boolean,
  search: string,
  diagram: string,
): void {
  let route: string | undefined;
  let loaded = false;
  let ownsSearch = false;
  let searchParameters: unknown;

  const canDefer = (ctx: ExtensionContext) => {
    const model = ctx.model;
    const active = pi.getActiveTools();
    const tools = pi.getAllTools();
    if (
      ctx.mode !== "tui" ||
      model === undefined ||
      typeof model.api !== "string" ||
      !supportedApis.has(model.api) ||
      inPlanning(ctx) ||
      (toolDialect(model.id) === "claude") !== (diagram === claudeDiagramTool) ||
      !active.includes(diagram) ||
      (diagram === claudeDiagramTool &&
        admittedDiagramAlias(pi, diagram, model.id) !== diagramTool) ||
      tools.some(
        (tool) => tool.name === "tool_search" && tool.sourceInfo.path !== "builtin:tool-search",
      ) ||
      !tools.some(
        (tool) =>
          tool.name === diagram &&
          tool.exposure === "model-only" &&
          tool.parameters === diagramParameters,
      )
    ) {
      return undefined;
    }

    const selected = `${model.provider}/${model.id}`;
    return routes.includes("*") || routes.includes(selected) ? selected : undefined;
  };
  const saved = (ctx: ExtensionContext, selected?: string) => {
    const entry = ctx.sessionManager.getBranch().findLast((item) => {
      if (item.type !== "custom" || item.customType !== preferenceEntry) {
        return false;
      }

      const record = recordSchema.safeParse(item.data);
      return record.success && (selected === undefined || record.data.route === selected);
    });
    return entry?.type === "custom" ? recordSchema.parse(entry.data) : undefined;
  };

  const register = createToolSearchExtension();
  const sync = (ctx: ExtensionContext, starting = false) => {
    const active = pi.getActiveTools();
    const hasSearch = active.includes(search);
    if (
      searchParameters === undefined ||
      !pi.getAllTools().some((tool) => tool.name === search && tool.parameters === searchParameters)
    ) {
      route = undefined;
      loaded = false;
      ownsSearch = false;
      return;
    }

    const previous = route;
    const wasLoaded = loaded;
    const next = canDefer(ctx);
    if (!starting && next === previous) {
      return;
    }

    const record = next === undefined ? undefined : saved(ctx, next);
    route = next;
    loaded = record?.loaded === true;
    if (next !== undefined) {
      if (record === undefined) {
        pi.appendEntry(preferenceEntry, { route: next, loaded: false });
      }

      if (!hasSearch || previous !== next || wasLoaded !== loaded) {
        pi.setActiveTools(hasSearch ? active : [...active, search]);
      }
    } else if (hasSearch && (ownsSearch || saved(ctx) !== undefined)) {
      pi.setActiveTools(active.filter((name) => name !== search));
    }

    ownsSearch = next !== undefined;
  };

  pi.on("session_start", async (_event, ctx) => {
    if (
      process.env["STUDIO_EXPLICIT_LEAD_TOOLS"] === "1" ||
      pi.getSettings().defaultTools !== undefined
    ) {
      return;
    }

    if (searchParameters === undefined) {
      if (pi.getAllTools().some(({ name }) => name === search)) {
        return;
      }

      if (routes.length === 0 && saved(ctx) === undefined) {
        return;
      }

      await register({
        ...pi,
        registerTool(tool) {
          const parameters = { ...tool.parameters };
          searchParameters = parameters;
          pi.registerTool({
            ...tool,
            name: search,
            label: "Find architecture tools",
            parameters,
            description:
              "Search for the architecture diagram tool by intent and load it for the next model call.",
            reachesTools: () => [diagram],
            prepareLoadout() {
              if (route === undefined) {
                return { hiddenDeclarations: [search] };
              }

              return loaded ? undefined : { hiddenDeclarations: [diagram] };
            },
          });
        },
        getActiveTools: () => pi.getActiveTools().filter((name) => loaded || name !== diagram),
        // The native ranker sees the diagram as deferred inside search only. Its registered
        // model-only exposure still keeps Code Mode from invoking it.
        getAllTools: () =>
          route === undefined || loaded
            ? []
            : pi
                .getAllTools()
                .flatMap((tool) =>
                  tool.name === diagram &&
                  tool.parameters === diagramParameters &&
                  pi.getActiveTools().includes(diagram)
                    ? [{ ...tool, exposure: "deferred" as const }]
                    : [],
                ),
        setActiveTools(names) {
          if (
            route === undefined ||
            !names.includes(diagram) ||
            !pi.getActiveTools().includes(diagram)
          ) {
            return;
          }

          loaded = true;
          pi.appendEntry(preferenceEntry, { route, loaded });
          pi.setActiveTools(pi.getActiveTools());
        },
      });
    }

    sync(ctx, true);
  });
  pi.on("session_tree", (_event, ctx) => {
    sync(ctx, true);
  });
  pi.on("model_select", (_event, ctx) => {
    sync(ctx);
  });
  pi.on("before_agent_start", (_event, ctx) => {
    sync(ctx);
  });
  pi.on("turn_end", (_event, ctx) => {
    sync(ctx);
  });
  pi.on("tool_call", (event, ctx) => {
    if (route === undefined || !pi.getActiveTools().includes(search)) {
      return undefined;
    }

    if (event.toolName === search && canDefer(ctx) !== route) {
      return { block: true, reason: "Tool discovery is unavailable in this mode." };
    }

    if (event.toolName === diagram && !loaded && canDefer(ctx) === route) {
      return {
        block: true,
        reason: `Find the architecture diagram tool with ${search} before calling it.`,
      };
    }

    return undefined;
  });
}
