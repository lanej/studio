import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { Type } from "typebox";
import { z } from "zod";
import { loadConfig, type StudioConfig } from "../config.ts";
import type { MergeOverride } from "./store.ts";
import { producerExecutionClient, projectFingerprint } from "../integrations/producer-api.ts";
import type { RuntimeProject } from "./target.ts";

export function effectiveMergePolicy(
  project: string,
  config: StudioConfig,
  override: MergeOverride | undefined,
) {
  const configured = config.runtime.projects.find((item) => item.source.projectId === project);

  return {
    project,
    enabled: configured !== undefined && (override?.enabled ?? configured.merge),
    origin: override === undefined ? "configuration" : "lead override",
    override: override ?? null,
  };
}

function decodeMergeOverride(override: MergeOverride | undefined): MergeOverride | null {
  if (override === undefined) {
    return null;
  }

  const { enabled, actor, reason, at } = override;
  return { enabled, actor, reason, at };
}

export async function mergePolicy(project: string) {
  const { policy } = await producerExecutionClient().getProjectMergePolicy({ projectId: project });
  if (policy?.project !== project) {
    throw new Error("Producer returned a different project policy");
  }

  const { enabled, origin, override } = policy;
  return { project, enabled, origin, override: decodeMergeOverride(override) };
}

export function registerProjectPolicy(
  pi: ExtensionAPI,
  selectedProject: (ctx: ExtensionContext) => RuntimeProject | undefined,
): void {
  pi.registerTool({
    name: "studio_project_merge_policy",
    label: "Project merge policy",
    description:
      "Inspect or override this project's automatic-merge default. Only the lead can change this project-scoped policy; mandatory independent review and current-head checks remain required. Supply a reason for a change.",
    parameters: Type.Object({
      merge: Type.Optional(
        Type.Union([Type.Literal("on"), Type.Literal("off"), Type.Literal("default")]),
      ),
      reason: Type.Optional(Type.String()),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      const parsed = z
        .object({
          merge: z.enum(["on", "off", "default"]).optional(),
          reason: z.string().trim().min(1).optional(),
        })
        .parse(params);
      const approved = selectedProject(ctx);
      if (!approved) {
        throw new Error("Approve a Morris plan before using its runtime merge policy");
      }

      const config = await loadConfig();
      const project = config.runtime.projects.find(
        (item) =>
          item.source.projectId === approved.id &&
          item.source.url === approved.source.url &&
          realpathSync(item.root) === realpathSync(ctx.cwd),
      );
      if (!project) {
        throw new Error("Configure this runtime project before changing merge policy");
      }

      if (parsed.merge !== undefined) {
        if (parsed.reason === undefined) {
          throw new Error(
            "Explain why this project's merge default is being overridden or restored",
          );
        }

        await producerExecutionClient().setProjectMergePolicy({
          projectId: project.source.projectId,
          sourceFingerprint: projectFingerprint(approved.source),
          actor: ctx.sessionManager.getSessionId(),
          reason: parsed.reason,
          action:
            parsed.merge === "default"
              ? { case: "restoreDefault", value: true }
              : { case: "enabled", value: parsed.merge === "on" },
        });
      }

      const policy = await mergePolicy(project.source.projectId);

      return {
        content: [{ type: "text", text: JSON.stringify(policy) }],
        details: policy,
      };
    },
  });
}
