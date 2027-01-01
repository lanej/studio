import { z } from "zod";
import { projectFingerprint } from "../integrations/producer-api.ts";
import { sha } from "./delivery-record.ts";
import { projectObjectGit } from "./git.ts";
import type { RuntimeProject } from "./target.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const guidanceBinding = z.object({
  version: z.literal(1),
  projectId: z.uuid(),
  commit: sha,
  policyDigest: digest,
  draftDigest: digest,
});

export type GuidanceBinding = z.infer<typeof guidanceBinding>;

export function checkGuidance(
  project: RuntimeProject,
  binding: GuidanceBinding,
  draftDigest: string,
): void {
  if (
    !project.guidance ||
    binding.projectId !== project.id ||
    binding.draftDigest !== draftDigest ||
    binding.policyDigest !== projectFingerprint(project.guidance)
  ) {
    throw new Error(
      "Guidance policy or approved task changed. Restore the accepted configuration or review again.",
    );
  }
}

export async function guidanceCandidate(
  project: RuntimeProject,
  draftDigest: string,
): Promise<GuidanceBinding> {
  const commit = (
    await projectObjectGit(project.root, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${project.base}^{commit}`,
    ])
  ).trim();

  return guidanceBinding.parse({
    version: 1,
    projectId: project.id,
    commit,
    draftDigest,
    policyDigest: projectFingerprint(project.guidance),
  });
}

/** A pinned ref lives as long as the retained graph or standalone attempt. */
export async function retainGuidance(
  project: RuntimeProject,
  id: string,
  binding: GuidanceBinding,
): Promise<void> {
  const ref = `refs/studio/guidance/${project.id}/${z.uuid().parse(id)}`;
  try {
    await projectObjectGit(project.root, [
      "update-ref",
      "--no-deref",
      ref,
      binding.commit,
      "0".repeat(40),
    ]);
  } catch (error) {
    const actual = (await projectObjectGit(project.root, ["rev-parse", "--verify", ref])).trim();
    if (actual !== binding.commit) {
      throw new Error("The retained guidance revision changed", { cause: error });
    }
  }
}
