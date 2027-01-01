import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ReasoningLevel } from "../config.ts";
import { stateDirectory } from "../config/state.ts";
import { parseMorrisPlan, parseMorrisSpec } from "../planning/markdown.ts";
import { LeadMode } from "../planning/plan.ts";
import {
  preserveDecisions,
  requireAnswerInDraft,
  SpecStatus,
  type LeadSpecification,
} from "../socrates/spec.ts";
import type { Discovery } from "./model.ts";
import { saveDiscoveryPlan } from "./plan.ts";
import { privateWorkspace } from "./research-workspace.ts";

type Source = NonNullable<LeadSpecification["markdown"]>;

export function draftDirectory(row: Discovery, root = stateDirectory()) {
  return privateWorkspace("drafts", row.id, root, row.project);
}

function read(path: string) {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }

    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) {
      throw new Error(`Expected a regular draft without links under 1 MiB at ${path}`);
    }

    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

export function readDrafts(row: Discovery, root = stateDirectory()): Source {
  const directory = draftDirectory(row, root);
  const spec = read(join(directory, "spec.md"));
  if (spec === undefined) {
    throw new Error(`Write spec.md in ${directory}`);
  }

  const plan = read(join(directory, "plan.md"));
  if (plan === undefined && row.specification?.markdown?.plan !== undefined) {
    throw new Error("Restore plan.md before validation");
  }

  return { spec, ...(plan === undefined ? {} : { plan }) };
}

export function assertCurrentFiles(row: Discovery, root = stateDirectory()) {
  if (
    row.specification?.markdown &&
    !isDeepStrictEqual(row.specification.markdown, readDrafts(row, root))
  ) {
    throw new Error(
      "Morris files changed. Run /morris-validate and review the new draft before continuing.",
    );
  }
}

// A follow-up owns a new directory. Never reuse or rewrite the approved discovery's files.
export function seedRevision(row: Discovery, root: string) {
  const spec = row.specification;
  if (!spec?.markdown) {
    return;
  }

  spec.markdown = { spec: spec.markdown.spec };
  writeFileSync(join(draftDirectory(row, root), "spec.md"), spec.markdown.spec, {
    flag: "wx",
    mode: 0o600,
  });
}

export function validateDrafts(row: Discovery, source: Source, defaultReasoning: ReasoningLevel) {
  const spec = row.specification;
  if (
    !spec ||
    row.handoff ||
    row.approved !== undefined ||
    row.leadPlan.mode !== LeadMode.Planning ||
    spec.acceptedRevision !== row.revision
  ) {
    throw new Error("Select a current, unapproved Morris discovery");
  }

  if (!spec.markdown && (spec.draft || row.leadPlan.draft)) {
    throw new Error("Use the existing editor for this structured draft");
  }

  if (spec.exchange && !spec.exchange.answer) {
    throw new Error("Answer the pending Morris question before editing");
  }

  if (spec.status === SpecStatus.Frozen && source.spec !== spec.markdown?.spec) {
    throw new Error("Use /spec-reopen before changing spec.md");
  }

  const parsed = parseMorrisSpec(source.spec);
  const { draft } = parsed;
  if (spec.markdown?.spec !== source.spec) {
    preserveDecisions(spec.draft, draft);
    requireAnswerInDraft(spec, draft);
    spec.draft = draft;
    spec.coverageRevision = undefined;
    spec.exchange = undefined;
  }

  if (!spec.draft) {
    throw new Error("Write spec.md first");
  }

  if (source.plan !== undefined) {
    const plan = parseMorrisPlan(source.plan, parsed, defaultReasoning);
    if (!row.revises) {
      for (const [fragment, id] of parsed.requirementIds) {
        if (!plan.tasks.some((task) => task.requirements.includes(id))) {
          throw new Error(`plan.md · Tasks — Add a task covering spec.md#${fragment}`);
        }
      }
    }

    saveDiscoveryPlan(row, plan);
  } else if (row.leadPlan.draft) {
    throw new Error("Restore plan.md before validation");
  }

  spec.markdown = source;
}
