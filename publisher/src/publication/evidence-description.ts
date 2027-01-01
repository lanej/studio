import { decodeHTMLStrict } from "entities";
import type { Token, Tokens } from "marked";
import type { TriggeredEvidenceContract } from "./evidence-paths.js";
import {
  coverageAxes,
  coverageCombinations,
  requirementLabel,
  substantiveEvidenceText,
  type EvidenceField,
  type EvidenceTable,
} from "./evidence-definition.js";
import type { ReviewRevision } from "./review-model.js";

export function evidenceMarker(id: string, revision: ReviewRevision, table?: string) {
  const prefix = `contract ${id} ${revision.diffBase} ${revision.head}`;
  return table === undefined ? prefix : prefix + " " + table;
}

function labelList(values: string[]): string {
  return values.map((value) => JSON.stringify(value)).join(", ");
}

function boundedList(items: string[]): string {
  const limit = 8;
  const omitted = items.length - limit;

  return (
    items.slice(0, limit).join("; ") + (omitted > 0 ? "; plus " + String(omitted) + " more" : "")
  );
}

function fieldInstruction(field: EvidenceField, personal = false): string {
  let instruction: string = field.type;
  if (field.type === "text" && field.enum !== undefined) {
    instruction = "one of " + labelList(field.enum);
  }

  if (field.type === "image") {
    instruction =
      (personal ? "HTTPS or local file" : "HTTPS") + " Markdown image with descriptive alt text";
    if (field.imageKind === "screenshot") {
      instruction += " (Screenshot: description)";
    }

    if (field.imageKind === "diagram") {
      instruction += " (Diagram: description)";
    }
  }

  if (field.type === "link") {
    instruction = personal
      ? "descriptive HTTPS or local file Markdown link"
      : "descriptive HTTPS Markdown link";
  }

  if (field.type === "code") {
    instruction = "inline code";
  }

  if (field.type === "number") {
    instruction = "finite numeric value";
    if (field.min !== undefined) {
      instruction += " >= " + String(field.min);
    }

    if (field.max !== undefined) {
      instruction += " <= " + String(field.max);
    }
  }

  if (field.type === "boolean") {
    instruction = field.equals === undefined ? "true or false" : String(field.equals);
  }

  if (field.revision !== undefined) {
    instruction += " at " + (field.revision === "base" ? "merge base" : "head");
  }

  return field.name + ": " + instruction;
}

export function evidenceScaffold(
  contract: TriggeredEvidenceContract,
  revision: ReviewRevision,
): string {
  const parts = [
    `<!-- Evidence contract ${contract.id}: complete ${requirementLabel(contract.require)}; remove unused alternative tables. -->`,
  ];
  for (const table of contract.tables) {
    const columns = table.fields.map(({ name }) => name);
    const distinct = (table.distinct ?? []).map((group) => group.join(" / ")).join("; ");
    const required = table.fields.flatMap((field) =>
      field.type === "text" && field.requiredValues !== undefined
        ? ["Include every value for " + field.name + ": " + labelList(field.requiredValues) + "."]
        : [],
    );
    const axes = coverageAxes(table);
    const matrix =
      axes.length === 0
        ? []
        : [
            "Include every coverage combination: " +
              axes.map(([name, values]) => name + " (" + labelList(values) + ")").join(" × ") +
              " (" +
              String(coverageCombinations(axes).length) +
              " combinations).",
          ];
    const constraints = [...required, ...matrix];
    parts.push(
      [
        `<!-- ${table.id}: at least ${String(table.minRows ?? 1)} row(s). ${table.fields.map((field) => fieldInstruction(field)).join("; ")}.${distinct === "" ? "" : " Distinct within each row: " + distinct + "."}${constraints.length === 0 ? "" : " " + constraints.join(" ")} -->\n`,
        `<!-- review:${evidenceMarker(contract.id, revision, table.id)} -->\n`,
        "| " + columns.join(" | ") + " |",
        "| " + columns.map(() => "---").join(" | ") + " |",
        "| " + columns.map(() => "").join(" | ") + " |",
      ].join("\n"),
    );
  }
  return parts.join("\n\n");
}

function inlineText(token: Token): string {
  if (is<Tokens.Text>(token, "text")) {
    return token.tokens === undefined
      ? decodeHTMLStrict(token.text)
      : token.tokens.map(inlineText).join("");
  }

  if (is<Tokens.Codespan>(token, "codespan") || is<Tokens.Escape>(token, "escape")) {
    return token.text;
  }

  if (
    is<Tokens.Strong>(token, "strong") ||
    is<Tokens.Em>(token, "em") ||
    is<Tokens.Link>(token, "link")
  ) {
    return token.tokens.map(inlineText).join("");
  }

  return "";
}

function cellText(cell: Tokens.TableCell | undefined): string {
  return cell?.tokens.map(inlineText).join("").trim() ?? "";
}

function finiteNumber(text: string): boolean {
  return (
    /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(text) && Number.isFinite(Number(text))
  );
}

function evidenceUrl(href: string, personal: boolean): string | undefined {
  const url = URL.parse(href);
  if (
    url !== null &&
    (url.protocol === "https:" ||
      (personal &&
        url.protocol === "file:" &&
        url.hostname === "" &&
        url.search === "" &&
        url.hash === "")) &&
    url.username === "" &&
    url.password === ""
  ) {
    url.hash = "";
    return url.href;
  }

  return undefined;
}

function is<T extends Tokens.Generic>(token: Token | undefined, type: T["type"]): token is T {
  return token?.type === type;
}

type ImageEvidence = { kind: "image" | "screenshot" | "diagram"; label: string; url: string };

type FieldValue = { value: string | number | boolean; image?: ImageEvidence };

function image(
  cell: Tokens.TableCell | undefined,
  expected: ImageEvidence["kind"] | undefined,
  personal: boolean,
): ImageEvidence | undefined {
  const token = cell?.tokens[0];
  if (cell?.tokens.length !== 1 || !is<Tokens.Image>(token, "image")) {
    return undefined;
  }

  const alt = decodeHTMLStrict(token.text).trim();
  const prefix = /^(Screenshot|Diagram):\s*/iu.exec(alt);
  let kind: ImageEvidence["kind"] = "image";
  if (prefix !== null) {
    kind = prefix[1]?.toLowerCase() === "screenshot" ? "screenshot" : "diagram";
  }

  if (expected !== undefined && expected !== "image" && kind !== expected) {
    return undefined;
  }

  const label = prefix === null ? alt : alt.slice(prefix[0].length);
  const url = evidenceUrl(token.href, personal);
  if (url === undefined || (label.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) < 2) {
    return undefined;
  }

  return { kind, label, url };
}

function link(cell: Tokens.TableCell | undefined, personal: boolean): string | undefined {
  const token = cell?.tokens[0];
  if (cell?.tokens.length !== 1 || !is<Tokens.Link>(token, "link")) {
    return undefined;
  }

  if (!/[\p{L}]/u.test(token.text) || /^https?:/iu.test(token.text)) {
    return undefined;
  }

  return evidenceUrl(token.href, personal);
}

function labelToken(token: Token): boolean {
  if (is<Tokens.Text>(token, "text")) {
    return token.tokens?.every(labelToken) ?? true;
  }

  if (is<Tokens.Codespan>(token, "codespan") || is<Tokens.Escape>(token, "escape")) {
    return true;
  }

  if (
    is<Tokens.Strong>(token, "strong") ||
    is<Tokens.Em>(token, "em") ||
    is<Tokens.Link>(token, "link")
  ) {
    return token.tokens.every(labelToken);
  }

  return false;
}

function fieldValue(
  field: EvidenceField,
  cell: Tokens.TableCell | undefined,
  coverageAxis: boolean,
  personal: boolean,
): FieldValue | undefined {
  const text = cellText(cell);
  switch (field.type) {
    case "text":
      if (
        (coverageAxis || field.enum !== undefined || field.requiredValues !== undefined) &&
        cell?.tokens.every(labelToken) !== true
      ) {
        return undefined;
      }

      return substantiveEvidenceText(text) &&
        (field.enum === undefined || field.enum.includes(text))
        ? { value: text }
        : undefined;
    case "code": {
      const token = cell?.tokens[0];

      return cell?.tokens.length === 1 &&
        is<Tokens.Codespan>(token, "codespan") &&
        substantiveEvidenceText(text)
        ? { value: text }
        : undefined;
    }
    case "link": {
      const url = link(cell, personal);
      return url === undefined ? undefined : { value: url };
    }
    case "image": {
      const parsed = image(cell, field.imageKind, personal);
      return parsed === undefined ? undefined : { value: parsed.url, image: parsed };
    }
    case "number": {
      if (!finiteNumber(text)) {
        return undefined;
      }

      const value = Number(text);
      if (
        (field.min !== undefined && value < field.min) ||
        (field.max !== undefined && value > field.max)
      ) {
        return undefined;
      }

      return { value };
    }
    case "boolean": {
      if (text !== "true" && text !== "false") {
        return undefined;
      }

      const value = text === "true";
      return field.equals !== undefined && field.equals !== value ? undefined : { value };
    }
  }
}

export function evidenceTableMatches(definition: EvidenceTable, table: Tokens.Table): boolean {
  const actual = table.header.map(cellText);

  return (
    actual.length === definition.fields.length &&
    definition.fields.every(({ name }, index) => name === actual[index])
  );
}

export function checkEvidenceTable(
  contractId: string,
  definition: EvidenceTable,
  table: Tokens.Table,
  personal = false,
) {
  const images: ImageEvidence[] = [];
  const errors: string[] = [];
  const report = (message: string) =>
    errors.push(`Evidence contract "${contractId}/${definition.id}": ${message}`);
  if (!evidenceTableMatches(definition, table)) {
    report(
      "Use the generated table columns exactly: " +
        definition.fields.map(({ name }) => name).join(" | ") +
        ".",
    );
    return { images, errors };
  }

  if (table.rows.length < (definition.minRows ?? 1)) {
    report(
      "Populate the evidence table with at least " + String(definition.minRows ?? 1) + " row(s).",
    );
  }

  const missingValues = new Map(
    definition.fields.flatMap((field) =>
      field.type === "text" && field.requiredValues !== undefined
        ? [[field.name, new Set(field.requiredValues)] as const]
        : [],
    ),
  );
  const axes = coverageAxes(definition);
  const axisNames = new Set(axes.map(([name]) => name));
  const missingCombinations = new Map(
    coverageCombinations(axes).map(
      (combination) => [JSON.stringify(combination), combination] as const,
    ),
  );
  for (const [index, row] of table.rows.entries()) {
    const errorsBefore = errors.length;
    const values = new Map<string, FieldValue>();
    for (const [column, field] of definition.fields.entries()) {
      const value = fieldValue(field, row[column], axisNames.has(field.name), personal);
      if (value === undefined) {
        report("Row " + String(index + 1) + " needs " + fieldInstruction(field, personal) + ".");
      } else {
        values.set(field.name, value);
        if (value.image !== undefined) {
          images.push(value.image);
        }
      }
    }
    for (const group of definition.distinct ?? []) {
      const observed = group.flatMap((name) => {
        const result = values.get(name);
        return result === undefined ? [] : [result.value];
      });
      if (observed.length === group.length && new Set(observed).size !== group.length) {
        report("Row " + String(index + 1) + " needs distinct values for " + group.join(", ") + ".");
      }
    }
    if (errors.length === errorsBefore) {
      for (const [name, missing] of missingValues) {
        const value = values.get(name)?.value;
        if (typeof value === "string") {
          missing.delete(value);
        }
      }
      if (missingCombinations.size > 0) {
        missingCombinations.delete(JSON.stringify(axes.map(([name]) => values.get(name)?.value)));
      }
    }
  }
  for (const [name, missing] of missingValues) {
    if (missing.size > 0) {
      report(
        "Missing required values for " +
          name +
          ": " +
          boundedList([...missing].map((value) => JSON.stringify(value))) +
          ".",
      );
    }
  }
  if (missingCombinations.size > 0) {
    const combinations = [...missingCombinations.values()].map((combination) =>
      axes.map(([name], index) => name + "=" + JSON.stringify(combination[index])).join(", "),
    );
    report(
      "Missing " +
        String(combinations.length) +
        " coverage combination(s): " +
        boundedList(combinations) +
        ".",
    );
  }

  return { images, errors };
}
