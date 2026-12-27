import { isDeepStrictEqual } from "node:util";
import { realpathSync } from "node:fs";
import { z } from "zod";
import { loadConfig } from "@lanej/indie/config.ts";
import {
  checkGuidance,
  guidanceBinding,
  guidanceCandidate,
  retainGuidance,
  type GuidanceBinding,
} from "@lanej/indie/execution/guidance.ts";
import { ExecutionStore } from "@lanej/indie/execution/store.ts";
import { projectSchema, type RuntimeProject } from "@lanej/indie/execution/target.ts";
import { worktreeRelativePath } from "@lanej/indie/planning/paths.ts";
import { taskKey } from "@lanej/indie/planning/plan.ts";
import { projectResolver } from "../runtime/guidance/project.ts";
import { guidanceSession } from "../runtime/guidance/session.ts";
import type { ApprovedHandoff, PreviewGuidanceRequest } from "./execution_pb.ts";

type Scope = { key: string; owns: string[] };

/** Preview both roles with the proposed scope. Review is resolved again from the actual diff. */
export async function previewScopes(project: RuntimeProject, binding: GuidanceBinding, scopes: Scope[]) {
  const catalog = await projectResolver(project, binding.commit);
  const summary: string[] = [];
  for (const { key, owns } of scopes) {
    const names = new Map<string, { name: string; group?: string; roles: Set<string> }>();
    for (const role of ["worker", "reviewer"] as const) {
      await guidanceSession(catalog, role, owns, true, (items) => {
        for (const entry of items) {
          if (entry.reason === "reference") continue;
          const key = JSON.stringify([entry.source, entry.scope, entry.path, entry.reason]);
          const skillName = /\/skills\/([^/]+)\/SKILL\.md$/u.exec(entry.path)?.[1];
          const label = entry.state === "omitted" ? "omitted " : entry.reason === "optional" ? "optional " : "";
          const name = label + (skillName ?? entry.path);
          const group = entry.source === "shared" ? "shared" : entry.scope || ".";
          const row = names.get(key) ?? { name, ...(skillName ? { group } : {}), roles: new Set<string>() };
          row.roles.add(role);
          names.set(key, row);
        }
      });
    }
    const grouped = new Map<string, string[]>();
    const files = [];
    for (const { name, group, roles } of names.values()) {
      const label = roles.size === 2 ? name : `${name} (${[...roles][0]})`;
      if (!group) {
        files.push(label);
        continue;
      }
      const values = grouped.get(group) ?? [];
      values.push(label);
      grouped.set(group, values);
    }
    summary.push(`${key} · ${files.join(", ") || (grouped.size ? "skills only" : "no matching files")}`);
    for (const [scope, values] of grouped) summary.push(`  ${scope} skills · ${values.join(", ")}`);
  }
  if (Buffer.byteLength(JSON.stringify(summary)) > 32768) throw new Error("Narrow the plan's guidance selection");
  return summary;
}

export async function previewGuidance(request: PreviewGuidanceRequest) {
  const revision = z.uuid().parse(request.revision);
  const scopes = z
    .array(z.object({ key: taskKey, owns: z.array(worktreeRelativePath).max(20) }))
    .min(1)
    .max(12)
    .parse(request.scopes);
  const config = await loadConfig();
  const target = config.runtime.projects.find((item) => item.source.projectId === request.projectId);
  if (!config.runtime.enabled || !target?.guidance || target.source.reviewOnly)
    throw new Error("Configure managed guidance for this project first");
  const project = projectSchema.parse({ ...target, id: request.projectId, root: realpathSync(target.root) });
  const store = new ExecutionStore();
  try {
    const prior = store.intent(revision);
    if (prior && (!prior.guidance || prior.project !== project.id))
      throw new Error("This retained graph has no matching guidance approval");
    const binding =
      prior?.guidance ?? store.guidance(revision) ?? (await guidanceCandidate(project, request.draftDigest));
    checkGuidance(project, binding, request.draftDigest);
    return { binding, summary: await previewScopes(project, binding, scopes) };
  } finally {
    store.close();
  }
}

export async function bindGraph(
  project: RuntimeProject,
  revision: string,
  digest: string,
  scopes: Scope[],
  handoff: ApprovedHandoff | undefined,
  retained?: GuidanceBinding,
) {
  const approved = handoff?.guidance && guidanceBinding.parse(handoff.guidance);
  if (!project.guidance) {
    if (approved || retained) throw new Error("Managed guidance has been disabled since approval");
    return;
  }
  if (handoff && !approved) throw new Error("Review the guidance in a compatible Indie before enqueueing");
  const binding = retained ?? (await guidanceCandidate(project, digest));
  checkGuidance(project, binding, digest);
  if (approved && !isDeepStrictEqual(approved, binding)) {
    throw new Error(
      `Guidance changed after preview (${approved.commit.slice(0, 10)} → ${binding.commit.slice(0, 10)}). Save a new plan revision and review it again.`,
    );
  }
  if (!retained) {
    await previewScopes(project, binding, scopes);
    await retainGuidance(project, revision, binding);
  }
  return binding;
}
