import { digest, PublicationError } from "./contract.js";
import { personalEvidencePath } from "./evidence-defaults.js";
import { triggeredEvidenceContracts } from "./evidence-paths.js";
import { evidenceDigest, readEvidenceFile } from "./evidence-producers/files.js";
import { changedReviewPaths, reviewPlan } from "./review-planning.js";
import { parseReviewIntakeContract, reviewIntakeMaxBytes } from "./review-policy.js";

export async function personalEvidencePlan(root: string, base: string, head: string) {
  const target = await reviewPlan(root, base, head);
  const path = personalEvidencePath(root);
  const bytes = readEvidenceFile(path, reviewIntakeMaxBytes, "personal evidence policy");
  const policy = parseReviewIntakeContract(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (policy.schemaVersion !== 3) {
    throw new PublicationError("personal_policy", "Use a version 3 personal evidence policy.");
  }

  const personalDigest = evidenceDigest(bytes);
  const revision = {
    ...target.revision,
    policyDigest: digest({
      scope: "personal",
      personalDigest,
      target: target.revision.policyDigest,
    }),
  };
  const files = await changedReviewPaths(root, revision.diffBase, revision.head);

  return {
    kind: "personal_evidence_plan" as const,
    referenceScope: "personal" as const,
    revision,
    evidenceContracts: triggeredEvidenceContracts(policy.evidenceContracts ?? [], files),
    policyProvenance: {
      personal: { path, digest: personalDigest },
      target: {
        source: "policySource" in target ? target.policySource : "no_change",
        revision: target.revision,
        evidenceContracts: "evidenceContracts" in target ? target.evidenceContracts : [],
      },
    },
    changedPaths: files.slice(0, 80),
    omittedPaths: Math.max(0, files.length - 80),
  };
}
