import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { PublicationError } from "../contract.js";
import { ReviewRevisionSchema } from "../review-model.js";
import { evidenceDigest, evidenceJSON, readEvidenceFile } from "./files.js";
import {
  evidenceSHA256,
  evidenceTarget,
  requireEvidenceRevision,
  type EvidenceCell,
  type EvidenceProducer,
} from "./manifest.js";

const label = Type.String({ minLength: 1, maxLength: 160 });
const id = Type.String({ pattern: "^[a-z][a-z0-9_-]{0,63}$" });
const viewport = Type.Object({
  name: label,
  width: Type.Integer({ minimum: 1, maximum: 24000000 }),
  height: Type.Integer({ minimum: 1, maximum: 24000000 }),
});
const capture = Type.String({ pattern: "^capture-[0-9]+\\.png$" });
const status = Type.Union([Type.Literal("pass"), Type.Literal("fail")]);
const reference = Type.String({ pattern: "^(before|after)/capture-[0-9]+\\.png$" });
const date = Type.String({ minLength: 1, maxLength: 80 });
const reportKey = { id: label, createdAt: date };
const savedReport = Type.Object({
  version: Type.Literal(1),
  ...reportKey,
  status,
  summary: Type.Object({ errors: Type.Integer({ minimum: 0 }) }),
  pages: Type.Array(
    Type.Object({
      name: label,
      checkpoint: Type.Optional(label),
      viewport,
      screenshot: Type.Optional(Type.Union([capture, Type.Null()])),
      findings: Type.Array(Type.Object({ rule: label, severity: Type.String() }), {
        maxItems: 10000,
      }),
      coverage: Type.Optional(
        Type.Object({ layoutRules: Type.Array(Type.String()), accessibility: Type.Boolean() }),
      ),
      details: Type.Optional(
        Type.Object({
          complete: Type.Boolean(),
          scale: Type.Number(),
          width: Type.Integer({ minimum: 1 }),
          height: Type.Integer({ minimum: 1 }),
          expectedTiles: Type.Integer({ minimum: 0 }),
          capturedTiles: Type.Integer({ minimum: 0 }),
          tiles: Type.Array(Type.Unknown()),
        }),
      ),
      evidence: Type.Optional(
        Type.Object({
          kind: Type.Union([Type.Literal("fresh"), Type.Literal("reused")]),
          createdAt: date,
        }),
      ),
    }),
    { minItems: 1, maxItems: 256 },
  ),
});
const savedSide = Type.Object({
  name: Type.Union([Type.Literal("Before"), Type.Literal("After")]),
  image: Type.Optional(Type.Union([reference, Type.Null()])),
  width: Type.Integer({ minimum: 0 }),
  height: Type.Integer({ minimum: 0 }),
});
const comparison = Type.Object({
  version: Type.Literal(1),
  before: Type.Object({ ...reportKey, sha256: evidenceSHA256 }),
  after: Type.Object({ ...reportKey, sha256: evidenceSHA256 }),
  states: Type.Array(
    Type.Object({
      page: label,
      checkpoint: Type.Union([label, Type.Null()]),
      viewport,
      comparable: Type.Boolean(),
      reasons: Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 32 }),
      sides: Type.Array(savedSide, { minItems: 2, maxItems: 2 }),
    }),
    { minItems: 1, maxItems: 512 },
  ),
  artifacts: Type.Array(
    Type.Object({ file: Type.String({ maxLength: 200 }), sha256: evidenceSHA256 }),
    {
      minItems: 2,
      maxItems: 65536,
    },
  ),
});
const input = Type.Object(
  {
    revision: ReviewRevisionSchema,
    comparison: Type.String({ minLength: 1, maxLength: 4096 }),
    contractId: id,
    tableId: id,
    page: label,
    checkpoint: Type.Optional(label),
    viewports: Type.Optional(Type.Array(label, { minItems: 1, maxItems: 32, uniqueItems: true })),
    references: Type.Optional(
      Type.Record(reference, Type.String({ minLength: 1, maxLength: 2048 }), {
        maxProperties: 64,
        additionalProperties: false,
      }),
    ),
  },
  { additionalProperties: false },
);

type SavedReport = Static<typeof savedReport>;

type Page = SavedReport["pages"][number];

type SavedComparison = Static<typeof comparison>;

type State = SavedComparison["states"][number];

type Side = "before" | "after";

const maxArtifact = 32 * 1024 * 1024;
const badCapture = new Set([
  "review-error",
  "browser-error",
  "source-changed",
  "evidence-expired",
  "review-coverage",
]);

function fail(message: string): never {
  throw new PublicationError("viewrule_evidence", message);
}

function key(page: string, checkpoint: string | null, vw: State["viewport"]) {
  return JSON.stringify([page, checkpoint, vw.name, vw.width, vw.height]);
}

function inState(page: Page, state: State): boolean {
  return (
    key(page.name, page.checkpoint ?? null, page.viewport) ===
    key(state.page, state.checkpoint, state.viewport)
  );
}

function checkDirectory(directory: string) {
  try {
    if (!lstatSync(directory).isDirectory()) {
      throw new Error("Not a directory");
    }
  } catch {
    fail("Viewrule comparison must contain regular before/ and after/ directories (no symlinks).");
  }
}

function readReport(
  directory: string,
  side: Side,
  meta: SavedComparison[Side],
  artifacts: Map<string, string>,
) {
  const relative = side + "/report.json";
  const bytes = readEvidenceFile(
    join(directory, relative),
    maxArtifact,
    "Viewrule " + side + " report",
  );
  if (evidenceDigest(bytes) !== meta.sha256 || artifacts.get(relative) !== meta.sha256) {
    fail("Viewrule " + side + " report does not match the saved comparison digest.");
  }

  const value = evidenceJSON(bytes, "Viewrule " + side + " report");
  if (
    !Check(savedReport, value) ||
    value.id !== meta.id ||
    value.createdAt !== meta.createdAt ||
    !Number.isFinite(Date.parse(value.createdAt))
  ) {
    fail("Invalid or mismatched Viewrule version 1 " + side + " report.");
  }

  const identities = value.pages.map((page) =>
    key(page.name, page.checkpoint ?? null, page.viewport),
  );
  if (
    new Set(identities).size !== identities.length ||
    value.pages.some((page) => page.findings.some(({ rule }) => rule === "source-changed"))
  ) {
    fail("Viewrule " + side + " report has duplicate states or source changes during capture.");
  }

  if (
    (value.status === "pass") !== (value.summary.errors === 0) ||
    (value.status === "pass" &&
      value.pages.some((page) => page.findings.some(({ severity }) => severity === "error")))
  ) {
    fail("Viewrule " + side + " report has inconsistent status.");
  }

  return value;
}

function imageFor(
  directory: string,
  side: Side,
  state: State,
  report: SavedReport,
  baselineTime: number,
  artifacts: Map<string, string>,
  references: Record<string, string>,
  personal: boolean,
  budget: { remaining: number },
): EvidenceCell {
  const page = report.pages.find((entry) => inState(entry, state));
  const saved = state.sides.find(({ name }) => name === (side === "before" ? "Before" : "After"));
  const context = side + " " + state.page + "/" + state.viewport.name;
  if (
    page === undefined ||
    page.screenshot == null ||
    saved === undefined ||
    saved.image !== side + "/" + page.screenshot
  ) {
    fail("Missing or mismatched Viewrule screenshot for " + context + ".");
  }

  const detail = page.details;
  if (
    !page.coverage ||
    detail?.complete !== true ||
    detail.scale !== 1 ||
    detail.expectedTiles < 1 ||
    detail.capturedTiles !== detail.expectedTiles ||
    detail.tiles.length !== detail.expectedTiles ||
    page.findings.some(({ rule }) => badCapture.has(rule)) ||
    saved.width !== detail.width ||
    saved.height !== detail.height
  ) {
    fail("Incomplete Viewrule capture for " + context + ".");
  }

  if (
    side === "after" &&
    page.evidence?.kind === "reused" &&
    (!Number.isFinite(Date.parse(page.evidence.createdAt)) ||
      Date.parse(page.evidence.createdAt) < baselineTime)
  ) {
    fail("Reused Viewrule head capture predates the baseline: " + context + ".");
  }

  const digest = artifacts.get(saved.image);
  const url = personal
    ? pathToFileURL(join(directory, saved.image)).href
    : Object.hasOwn(references, saved.image)
      ? references[saved.image]
      : undefined;
  if (digest === undefined || url === undefined) {
    fail(
      "Provide a saved artifact digest and explicit reviewer-accessible reference for " +
        saved.image +
        ".",
    );
  }

  const bytes = readEvidenceFile(
    join(directory, saved.image),
    Math.min(maxArtifact, budget.remaining),
    "Viewrule screenshot",
  );
  budget.remaining -= bytes.length;
  if (
    evidenceDigest(bytes) !== digest ||
    bytes.length < 24 ||
    !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString("ascii", 12, 16) !== "IHDR" ||
    bytes.readUInt32BE(16) !== saved.width ||
    bytes.readUInt32BE(20) !== saved.height ||
    saved.width * saved.height > 24000000
  ) {
    fail("Viewrule screenshot digest or PNG dimensions do not match: " + saved.image + ".");
  }

  return { url, label: state.page + " " + state.viewport.name + " " + side, sha256: digest };
}

export const viewruleProducer: EvidenceProducer = {
  produce(context, inputFile) {
    const request = evidenceJSON(
      readEvidenceFile(inputFile, 128 * 1024, "Viewrule input"),
      "Viewrule input",
    );
    if (!Check(input, request)) {
      fail(
        "Use a Viewrule input with pinned revision, comparison file, target table, page, and explicit capture references.",
      );
    }

    requireEvidenceRevision(context.revision, request.revision);
    const personal = context.referenceScope === "personal";
    if (!personal && request.references === undefined) {
      fail("Provide explicit reviewer-accessible capture references.");
    }

    const table = evidenceTarget(context, request.contractId, request.tableId);
    const fields = table.fields.map(({ name }) => name);
    const hasViewport = fields.includes("Viewport");
    if (
      fields.length !== (hasViewport ? 4 : 3) ||
      !table.fields.every((field) => {
        if (field.name === "State" || field.name === "Viewport") {
          return field.type === "text" && field.revision === undefined;
        }

        if (field.name === "Before" || field.name === "After") {
          return (
            field.type === "image" &&
            field.imageKind === "screenshot" &&
            field.revision === (field.name === "Before" ? "base" : "head")
          );
        }

        return false;
      }) ||
      !fields.includes("State") ||
      !fields.includes("Before") ||
      !fields.includes("After")
    ) {
      fail(
        "Viewrule v1 produces State, optional Viewport, Before and After screenshot tables; use a generic manifest for other fields.",
      );
    }

    const comparisonFile = resolve(dirname(inputFile), request.comparison);
    if (basename(comparisonFile) !== "comparison.json") {
      fail("Pass the comparison.json from viewrule compare.");
    }

    const directory = realpathSync(dirname(comparisonFile));
    checkDirectory(join(directory, "before"));
    checkDirectory(join(directory, "after"));
    const raw = readEvidenceFile(
      join(directory, "comparison.json"),
      maxArtifact,
      "Viewrule comparison",
    );
    const saved = evidenceJSON(raw, "Viewrule comparison");
    if (!Check(comparison, saved)) {
      fail("Expected a version 1 Viewrule saved comparison.");
    }

    const artifacts = new Map(saved.artifacts.map(({ file, sha256 }) => [file, sha256]));
    if (artifacts.size !== saved.artifacts.length) {
      fail("Viewrule saved comparison has duplicate artifact paths.");
    }

    const before = readReport(directory, "before", saved.before, artifacts);
    const after = readReport(directory, "after", saved.after, artifacts);
    if (
      saved.before.sha256 === saved.after.sha256 ||
      Date.parse(before.createdAt) >= Date.parse(after.createdAt)
    ) {
      fail("Supply distinct chronological Viewrule before and after reviews.");
    }

    if (after.status !== "pass") {
      fail("Viewrule head report records a failing review; remediate and capture again.");
    }

    const pageStates = saved.states.filter(
      (state) => state.page === request.page && state.checkpoint === (request.checkpoint ?? null),
    );
    const names = pageStates.map((state) => state.viewport.name);
    if (new Set(names).size !== names.length) {
      fail("Viewrule comparison contains ambiguous viewport identities for this page/checkpoint.");
    }

    const selected = request.viewports ?? table.coverage?.["Viewport"] ?? names;
    if (selected.length === 0 || selected.length > 32) {
      fail("Select 1–32 comparable Viewrule viewports for an affected page/checkpoint.");
    }

    const budget = { remaining: 256 * 1024 * 1024 };
    const rows = selected.map((name) => {
      const state = pageStates.find((item) => item.viewport.name === name);
      if (state === undefined) {
        fail("Viewrule comparison is missing viewport " + name + ".");
      }

      if (!state.comparable || state.reasons.length !== 0) {
        fail(
          "Viewrule state " +
            name +
            " is not comparable: " +
            (state.reasons.length === 0 ? "comparison gap" : state.reasons.join(" ")) +
            ".",
        );
      }

      const label = state.page + (state.checkpoint === null ? "" : " / " + state.checkpoint);

      return {
        State: hasViewport ? label : label + " / " + name,
        ...(hasViewport ? { Viewport: name } : {}),
        Before: imageFor(
          directory,
          "before",
          state,
          before,
          Date.parse(before.createdAt),
          artifacts,
          request.references ?? {},
          personal,
          budget,
        ),
        After: imageFor(
          directory,
          "after",
          state,
          after,
          Date.parse(before.createdAt),
          artifacts,
          request.references ?? {},
          personal,
          budget,
        ),
      };
    });

    return {
      schemaVersion: 1,
      revision: request.revision,
      producer: "viewrule",
      sources: [
        { name: "Viewrule saved comparison", sha256: evidenceDigest(raw) },
        {
          name: "Viewrule before report",
          sha256: saved.before.sha256,
          reportedStatus: before.status,
        },
        { name: "Viewrule after report", sha256: saved.after.sha256, reportedStatus: after.status },
      ],
      tables: [{ contractId: request.contractId, tableId: request.tableId, rows }],
    };
  },
};
