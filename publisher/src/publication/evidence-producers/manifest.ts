import { fileURLToPath, pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import { evidenceDigest, readEvidenceFile } from "./files.js";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { lexer, type Token, type Tokens } from "marked";
import { PublicationError } from "../contract.js";
import { checkEvidenceTable, evidenceMarker } from "../evidence-description.js";
import {
  satisfiesEvidence,
  type EvidenceField,
  type EvidenceTable,
} from "../evidence-definition.js";
import type { TriggeredEvidenceContract } from "../evidence-paths.js";
import { ReviewRevisionSchema, type ReviewRevision } from "../review-model.js";

const id = Type.String({ pattern: "^[a-z][a-z0-9_-]{0,63}$" });
const fieldName = Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9 ./%()+:-]{0,79}$" });
const line = Type.String({ minLength: 1, maxLength: 500 });
export const evidenceSHA256 = Type.String({ pattern: "^[a-f0-9]{64}$" });
const reference = Type.Object(
  {
    url: Type.String({ minLength: 1, maxLength: 2048 }),
    label: line,
    sha256: Type.Optional(evidenceSHA256),
  },
  { additionalProperties: false },
);
const cell = Type.Union([line, Type.Number(), Type.Boolean(), reference]);

export const EvidenceManifestSchema = Type.Object(
  {
    schemaVersion: Type.Literal(1),
    revision: ReviewRevisionSchema,
    producer: id,
    sources: Type.Optional(
      Type.Array(
        Type.Object(
          {
            name: line,
            sha256: evidenceSHA256,
            reportedStatus: Type.Optional(Type.Union([Type.Literal("pass"), Type.Literal("fail")])),
          },
          { additionalProperties: false },
        ),
        { maxItems: 24 },
      ),
    ),
    tables: Type.Array(
      Type.Object(
        {
          contractId: id,
          tableId: id,
          rows: Type.Array(Type.Record(fieldName, cell, { minProperties: 1, maxProperties: 12 }), {
            minItems: 1,
            maxItems: 100,
          }),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 24 },
    ),
  },
  { additionalProperties: false },
);

export type EvidenceManifest = Static<typeof EvidenceManifestSchema>;

export type EvidenceCell = Static<typeof cell>;

export type EvidenceContext = {
  revision: ReviewRevision;
  evidenceContracts: TriggeredEvidenceContract[];
  referenceScope?: "personal";
};

export interface EvidenceProducer {
  produce(context: EvidenceContext, inputFile: string): EvidenceManifest;
}

export function parseEvidenceManifest(value: unknown): EvidenceManifest {
  if (!Check(EvidenceManifestSchema, value)) {
    throw new PublicationError(
      "evidence_manifest",
      "Use a valid version 1 evidence manifest with typed rows.",
    );
  }

  if (Buffer.byteLength(JSON.stringify(value)) > 128 * 1024) {
    throw new PublicationError("evidence_manifest", "Evidence manifest exceeds 128 KiB.");
  }

  return value;
}

export function requireEvidenceRevision(expected: ReviewRevision, actual: ReviewRevision): void {
  for (const key of ["base", "diffBase", "head", "policyDigest"] as const) {
    if (expected[key] !== actual[key]) {
      throw new PublicationError(
        "evidence_revision",
        "Evidence revision " +
          key +
          " differs from the current plan. Regenerate evidence for the pinned revisions.",
      );
    }
  }
}

export function evidenceTarget(
  context: EvidenceContext,
  contractId: string,
  tableId: string,
): EvidenceTable {
  const table = context.evidenceContracts
    .find(({ id }) => id === contractId)
    ?.tables.find(({ id }) => id === tableId);
  if (table === undefined) {
    throw new PublicationError(
      "evidence_target",
      "No triggered evidence table " + contractId + "/" + tableId + " in the target policy.",
    );
  }

  return table;
}

function plain(value: string): string {
  if (value.trim() !== value || value === "" || /[\p{Cc}\u2028\u2029]/u.test(value)) {
    throw new PublicationError(
      "evidence_cell",
      "Evidence labels and code must be nonempty, trimmed, single-line values.",
    );
  }

  return value.replace(/[&<>[\]*_~`|\\!]/gu, (char) => "&#" + String(char.charCodeAt(0)) + ";");
}

function code(value: string): string {
  plain(value);
  const fence = "`".repeat(
    1 + Math.max(0, ...[...value.matchAll(/`+/gu)].map((match) => match[0].length)),
  );
  return fence + " " + value.replaceAll("|", "\\|") + " " + fence;
}

function cellMarkdown(
  field: EvidenceField,
  value: EvidenceCell | undefined,
  personal: boolean,
  budget: { remaining: number },
): string {
  switch (field.type) {
    case "text":
      if (typeof value === "string") {
        return plain(value);
      }

      break;
    case "code":
      if (typeof value === "string") {
        return code(value);
      }

      break;
    case "number":
      if (typeof value === "number" && Number.isFinite(value)) {
        return String(value);
      }

      break;
    case "boolean":
      if (typeof value === "boolean") {
        return String(value);
      }

      break;
    case "link":
    case "image":
      if (typeof value === "object") {
        let url = URL.parse(value.url);
        if (
          url === null ||
          (url.protocol !== "https:" &&
            !(
              personal &&
              url.protocol === "file:" &&
              url.hostname === "" &&
              url.search === "" &&
              url.hash === ""
            )) ||
          url.username !== "" ||
          url.password !== "" ||
          /[\s<>|\\\p{Cc}]/u.test(value.url)
        ) {
          throw new PublicationError(
            "evidence_reference",
            personal
              ? "Use an absolute local file URL or HTTPS URL without credentials or Markdown delimiters."
              : "Use a reviewer-accessible HTTPS URL without credentials or Markdown delimiters.",
          );
        }

        if (url.protocol === "file:") {
          const file = fileURLToPath(url);
          const bytes = readEvidenceFile(
            file,
            Math.min(32 * 1024 * 1024, budget.remaining),
            "personal evidence artifact",
          );
          budget.remaining -= bytes.length;
          if (
            bytes.length === 0 ||
            (value.sha256 !== undefined && value.sha256 !== evidenceDigest(bytes))
          ) {
            throw new PublicationError(
              "evidence_reference",
              "Personal evidence artifact is empty or its digest does not match.",
            );
          }

          url = pathToFileURL(realpathSync(file));
        }

        let prefix = "";
        if (field.type === "image") {
          if (field.imageKind === "screenshot") {
            prefix = "Screenshot: ";
          }

          if (field.imageKind === "diagram") {
            prefix = "Diagram: ";
          }
        }

        return (
          (field.type === "image" ? "!" : "") +
          "[" +
          prefix +
          plain(value.label) +
          "](<" +
          url.href +
          ">)"
        );
      }

      break;
  }
  throw new PublicationError(
    "evidence_cell",
    "Field " + field.name + " requires a typed " + field.type + " value.",
  );
}

function isTable(token: Token | undefined): token is Tokens.Table {
  return token?.type === "table";
}

export function renderEvidenceManifest(context: EvidenceContext, manifest: EvidenceManifest) {
  requireEvidenceRevision(context.revision, manifest.revision);
  const present = new Map<string, Set<string>>();
  const snippets: string[] = [];
  const personal = context.referenceScope === "personal";
  const budget = { remaining: 256 * 1024 * 1024 };
  for (const item of manifest.tables) {
    const definition = evidenceTarget(context, item.contractId, item.tableId);
    const supplied = present.get(item.contractId) ?? new Set<string>();
    if (supplied.has(item.tableId)) {
      throw new PublicationError(
        "evidence_duplicate",
        "Supply each evidence table once: " + item.contractId + "/" + item.tableId,
      );
    }

    const fields = definition.fields.map(({ name }) => name);
    const rows = item.rows.map((row) => {
      if (
        Object.keys(row).length !== fields.length ||
        fields.some((name) => !Object.hasOwn(row, name))
      ) {
        throw new PublicationError(
          "evidence_fields",
          "Use exactly the declared fields for " +
            item.contractId +
            "/" +
            item.tableId +
            ": " +
            fields.join(", "),
        );
      }

      return definition.fields.map((field) =>
        cellMarkdown(field, row[field.name], personal, budget),
      );
    });
    const table = [fields, fields.map(() => "---"), ...rows]
      .map((row) => "| " + row.join(" | ") + " |")
      .join("\n");
    const tokens = lexer(table, { gfm: true });
    const parsed = tokens[0];
    if (tokens.length !== 1 || !isTable(parsed) || parsed.rows.length !== rows.length) {
      throw new PublicationError(
        "evidence_markdown",
        "The typed rows could not be represented as one Markdown table.",
      );
    }

    const checked = checkEvidenceTable(item.contractId, definition, parsed, personal);
    if (checked.errors.length > 0) {
      throw new PublicationError("evidence_incomplete", checked.errors.join(" "));
    }

    snippets.push(
      "<!-- review:" +
        evidenceMarker(item.contractId, context.revision, item.tableId) +
        " -->\n\n" +
        table,
    );
    supplied.add(item.tableId);
    present.set(item.contractId, supplied);
  }
  const satisfied = context.evidenceContracts.filter((contract) =>
    satisfiesEvidence(contract.require, present.get(contract.id) ?? new Set()),
  );
  const satisfiedContracts = satisfied.map(({ id }) => id);
  const remainingContracts = context.evidenceContracts
    .filter(({ id }) => !satisfiedContracts.includes(id))
    .map(({ id, require }) => ({ id, require }));
  const result = {
    kind: "evidence_tables" as const,
    manifest,
    markdown: personal ? "" : snippets.join("\n\n"),
    satisfiedContracts,
    remainingContracts,
    complete: remainingContracts.length === 0,
    provenance: "caller_asserted" as const,
  };
  if (Buffer.byteLength(JSON.stringify(result)) > 512 * 1024) {
    throw new PublicationError(
      "evidence_output",
      "Evidence output exceeds 512 KiB; use fewer tables or rows.",
    );
  }

  return result;
}
