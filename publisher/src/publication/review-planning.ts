import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { Check } from "typebox/value";
import { contractPath, digest, parseContract, PublicationError } from "./contract.js";
import {
  descriptionContract,
  descriptionLimits,
  descriptionTemplate,
} from "./review-description.js";
import { triggeredEvidenceContracts } from "./evidence-paths.js";
import { defaultReviewPolicy } from "./review-definition.js";
import {
  repositoryPath,
  resolveReviewPlan,
  ReviewAssessmentSchema,
  type ReviewRevision,
} from "./review-model.js";
import {
  effectiveReviewLevels,
  parseReviewIntakeContract,
  reviewIntakeMaxBytes,
  reviewIntakePath,
} from "./review-policy.js";

const exec = promisify(execFile);
const maxBytes = 128 * 1024;
const displayedPaths = 80;

function reviewGit(root: string) {
  return async (...args: string[]): Promise<string> => {
    const output = await exec("git", args, {
      cwd: root,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" },
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    });
    return output.stdout;
  };
}

export async function changedReviewPaths(
  root: string,
  diffBase: string,
  head: string,
): Promise<string[]> {
  const git = reviewGit(root);

  return (
    await git(
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--no-relative",
      "--ignore-submodules=none",
      "--name-only",
      "-z",
      diffBase,
      head,
      "--",
    )
  )
    .split("\0")
    .filter((path) => path !== "");
}

export async function reviewPlan(
  root: string,
  baseRef: string,
  headRef: string,
  assessmentFile?: string,
  expectedIntake?: string,
) {
  const git = reviewGit(root);

  async function commit(ref: string): Promise<string> {
    try {
      return (await git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}")).trim();
    } catch {
      throw new PublicationError(
        "review_ref",
        "Use a locally available Git commit or branch for --base and --head.",
      );
    }
  }

  const [base, head] = await Promise.all([commit(baseRef), commit(headRef)]);
  let diffBase: string;
  try {
    diffBase = (await git("merge-base", base, head)).trim();
  } catch {
    throw new PublicationError(
      "review_merge_base",
      "The review refs need a locally available common ancestor.",
    );
  }
  const files = await changedReviewPaths(root, diffBase, head);
  const policyEntry = await git("ls-tree", "--full-tree", base, "--", contractPath);
  if (policyEntry !== "" && !/^100(?:644|755) blob /u.test(policyEntry)) {
    throw new PublicationError(
      "review_policy",
      "The base revision's publication contract must be a regular file.",
    );
  }

  const contract =
    policyEntry === ""
      ? undefined
      : parseContract(await git("cat-file", "blob", base + ":" + contractPath));
  const intakeEntry = await git("ls-tree", "--full-tree", base, "--", reviewIntakePath);
  let intakeRaw: string | undefined;
  if (intakeEntry !== "") {
    const blob = /^100(?:644|755) blob ([a-f0-9]+)\t/u.exec(intakeEntry)?.[1];
    if (
      blob === undefined ||
      Number((await git("cat-file", "-s", blob)).trim()) > reviewIntakeMaxBytes
    ) {
      throw new PublicationError(
        "review_policy",
        reviewIntakePath + " must be a regular file of at most 16 KiB.",
      );
    }

    intakeRaw = await git("cat-file", "blob", blob);
  }

  if (expectedIntake !== undefined && expectedIntake !== intakeRaw) {
    throw new PublicationError(
      "review_policy",
      "The local target review contract must match the saved GitHub contract.",
    );
  }

  const intake = intakeRaw === undefined ? undefined : parseReviewIntakeContract(intakeRaw);
  const levels = effectiveReviewLevels(intake);
  const observedEvidence =
    intake?.schemaVersion === 3 ? intake.observedEvidence : defaultReviewPolicy.observedEvidence;
  const rules =
    intake !== undefined && intake.schemaVersion !== 1 ? intake.rules : (contract?.review ?? []);
  const policySource =
    intake !== undefined
      ? reviewIntakePath
      : contract === undefined
        ? "publisher_defaults"
        : contractPath;
  if (
    new Set(rules.map(({ id }) => id)).size !== rules.length ||
    rules.some(({ pathPrefix }) => pathPrefix !== undefined && !repositoryPath(pathPrefix))
  ) {
    throw new PublicationError(
      "review_policy",
      "Use unique review rule IDs and repository-relative path prefixes.",
    );
  }

  const evidenceContracts = intake?.schemaVersion === 3 ? (intake.evidenceContracts ?? []) : [];
  const triggered = triggeredEvidenceContracts(evidenceContracts, files);
  const revision: ReviewRevision = {
    base,
    head,
    diffBase,
    policyDigest: digest({
      version: 3,
      intake: intake?.schemaVersion ?? null,
      rules,
      levels,
      observedEvidence,
      ...(evidenceContracts.length === 0 ? {} : { evidenceContracts }),
    }),
  };
  if (files.length === 0) {
    return { kind: "no_change" as const, revision };
  }

  if (assessmentFile === undefined) {
    return {
      kind: "review_briefing" as const,
      revision,
      policySource,
      template: contract?.template ?? ".github/pull_request_template.md",
      rules,
      observedEvidence,
      evidenceContracts: triggered,
      reviewLevels: levels,
      changedPaths: files.slice(0, displayedPaths),
      omittedPaths: Math.max(0, files.length - displayedPaths),
      assessmentSchema: ReviewAssessmentSchema,
      assessment: { revision, findings: [] },
      instructions: [
        "Inspect the pinned diff from diffBase to head and relevant callers, tests and contracts. Use committed text as evidence.",
        "Report the consequence of each finding. Mark inferences and unknowns with the question a reviewer needs answered.",
        "When claiming behavior is preserved across a changed execution path, cite the check that establishes it or ask how to verify it.",
        "Cite before lines from diffBase and after lines from head. For observed findings, cite at least one changed path.",
      ],
    };
  }

  let value: unknown;
  try {
    const info = await stat(assessmentFile);
    if (!info.isFile() || info.size > maxBytes) {
      throw new Error("Invalid assessment file");
    }

    const raw = await readFile(assessmentFile);
    if (raw.byteLength > maxBytes) {
      throw new Error("Assessment exceeds the byte limit");
    }

    value = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new PublicationError(
      "review_assessment",
      "Provide a regular assessment file containing at most 128 KiB of JSON.",
    );
  }
  if (!Check(ReviewAssessmentSchema, value)) {
    throw new PublicationError(
      "review_assessment",
      "Match assessmentSchema from the briefing and provide at least one finding.",
    );
  }

  if (
    (["base", "head", "diffBase", "policyDigest"] as const).some(
      (key) => value.revision[key] !== revision[key],
    )
  ) {
    throw new PublicationError(
      "review_stale",
      "The review revision or policy changed. Generate a new briefing and assess it.",
    );
  }

  if (new Set(value.findings.map(({ id }) => id)).size !== value.findings.length) {
    throw new PublicationError("review_assessment", "Use a unique ID for each finding.");
  }

  const lineCounts = new Map<string, number>();
  const changed = new Set(files);
  for (const finding of value.findings) {
    for (const { side, path, line } of finding.sources) {
      if (!repositoryPath(path)) {
        throw new PublicationError(
          "review_source",
          "Use a valid repository-relative path in every citation.",
        );
      }

      const object = (side === "before" ? diffBase : head) + ":" + path;
      let count = lineCounts.get(object);
      if (count === undefined) {
        try {
          const contents = await git("cat-file", "blob", object);
          if (contents.includes("\0")) {
            throw new Error("Binary source");
          }

          count =
            contents === "" ? 0 : contents.split("\n").length - Number(contents.endsWith("\n"));
        } catch {
          throw new PublicationError(
            "review_source",
            "Use a readable committed text blob on the named side for " + path + ".",
          );
        }
        lineCounts.set(object, count);
      }

      if (line > count) {
        throw new PublicationError(
          "review_source",
          "Citation line does not exist on the named side for " + path + ".",
        );
      }
    }
    if (finding.status === "observed" && !finding.sources.some(({ path }) => changed.has(path))) {
      throw new PublicationError(
        "review_source",
        "An observed finding must cite at least one path changed by the review.",
      );
    }
  }
  const plan = {
    ...resolveReviewPlan(value, rules, files, { levels, observedEvidence }, triggered),
    policySource,
  };

  return {
    ...plan,
    descriptionContract: descriptionContract(plan),
    descriptionLimits: descriptionLimits(plan),
    descriptionTemplate: descriptionTemplate(plan),
  };
}
