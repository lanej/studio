import { decodeHTMLStrict } from "entities";
import type { Token, Tokens } from "marked";
import type { TriggeredEvidenceContract } from "./evidence-paths.js";
import { requirementLabel, type EvidenceField, type EvidenceTable } from "./evidence-definition.js";
import type { ReviewRevision } from "./review-model.js";

export function evidenceMarker(id: string, revision: ReviewRevision, table?: string) {
  const prefix = `contract ${id} ${revision.diffBase} ${revision.head}`;
  return table === undefined ? prefix : prefix + " " + table;
}

function fieldInstruction(field: EvidenceField): string {
  let instruction: string = field.type;
  if (field.type === "image") {
    instruction = "HTTPS Markdown image with descriptive alt text";
    if (field.imageKind === "screenshot") instruction += " (Screenshot: description)";
    if (field.imageKind === "diagram") instruction += " (Diagram: description)";
  }
  if (field.type === "link") instruction = "descriptive HTTPS Markdown link";
  if (field.type === "code") instruction = "inline code";
  if (field.type === "number") {
    instruction = "finite numeric value";
    if (field.min !== undefined) instruction += " >= " + String(field.min);
    if (field.max !== undefined) instruction += " <= " + String(field.max);
  }
  if (field.type === "boolean") instruction = field.equals === undefined ? "true or false" : String(field.equals);
  if (field.revision !== undefined) instruction += " at " + (field.revision === "base" ? "merge base" : "head");
  return field.name + ": " + instruction;
}

export function evidenceScaffold(contract: TriggeredEvidenceContract, revision: ReviewRevision): string {
  const parts = [
    `<!-- Evidence contract ${contract.id}: complete ${requirementLabel(contract.require)}; remove unused alternative tables. -->`,
  ];
  for (const table of contract.tables) {
    const columns = table.fields.map(({ name }) => name);
    const distinct = (table.distinct ?? []).map((group) => group.join(" / ")).join("; ");
    parts.push(
      [
        `<!-- ${table.id}: at least ${String(table.minRows ?? 1)} row(s). ${table.fields.map(fieldInstruction).join("; ")}.${distinct === "" ? "" : " Distinct within each row: " + distinct + "."} -->\n`,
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
    return token.tokens === undefined ? decodeHTMLStrict(token.text) : token.tokens.map(inlineText).join("");
  }
  if (is<Tokens.Codespan>(token, "codespan") || is<Tokens.Escape>(token, "escape")) return token.text;
  if (is<Tokens.Strong>(token, "strong") || is<Tokens.Em>(token, "em") || is<Tokens.Link>(token, "link"))
    return token.tokens.map(inlineText).join("");
  return "";
}

function cellText(cell: Tokens.TableCell | undefined): string {
  return cell?.tokens.map(inlineText).join("").trim() ?? "";
}

function substantive(text: string): boolean {
  return (
    /[\p{L}\p{N}]/u.test(text) &&
    !/^(?:tbd|todo|n\/?a|none|unknown|pending|placeholder|not available|replace me)$/iu.test(text)
  );
}

function finiteNumber(text: string): boolean {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(text) && Number.isFinite(Number(text));
}

function httpsUrl(href: string): string | undefined {
  const url = URL.parse(href);
  if (url?.protocol === "https:" && url.username === "" && url.password === "") {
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
): ImageEvidence | undefined {
  const token = cell?.tokens[0];
  if (cell?.tokens.length !== 1 || !is<Tokens.Image>(token, "image")) return undefined;
  const alt = decodeHTMLStrict(token.text).trim();
  const prefix = /^(Screenshot|Diagram):\s*/iu.exec(alt);
  let kind: ImageEvidence["kind"] = "image";
  if (prefix !== null) kind = prefix[1]?.toLowerCase() === "screenshot" ? "screenshot" : "diagram";
  if (expected !== undefined && expected !== "image" && kind !== expected) return undefined;
  const label = prefix === null ? alt : alt.slice(prefix[0].length);
  const url = httpsUrl(token.href);
  if (url === undefined || (label.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) < 2) return undefined;
  return { kind, label, url };
}

function link(cell: Tokens.TableCell | undefined): string | undefined {
  const token = cell?.tokens[0];
  if (cell?.tokens.length !== 1 || !is<Tokens.Link>(token, "link")) return undefined;
  if (!/[\p{L}]/u.test(token.text) || /^https?:/iu.test(token.text)) return undefined;
  return httpsUrl(token.href);
}

function fieldValue(field: EvidenceField, cell: Tokens.TableCell | undefined): FieldValue | undefined {
  const text = cellText(cell);
  switch (field.type) {
    case "text":
      return substantive(text) ? { value: text } : undefined;
    case "code": {
      const token = cell?.tokens[0];
      return cell?.tokens.length === 1 && is<Tokens.Codespan>(token, "codespan") && substantive(text)
        ? { value: text }
        : undefined;
    }
    case "link": {
      const url = link(cell);
      return url === undefined ? undefined : { value: url };
    }
    case "image": {
      const parsed = image(cell, field.imageKind);
      return parsed === undefined ? undefined : { value: parsed.url, image: parsed };
    }
    case "number": {
      if (!finiteNumber(text)) return undefined;
      const value = Number(text);
      if ((field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max))
        return undefined;
      return { value };
    }
    case "boolean": {
      if (text !== "true" && text !== "false") return undefined;
      const value = text === "true";
      return field.equals !== undefined && field.equals !== value ? undefined : { value };
    }
  }
}

export function evidenceTableMatches(definition: EvidenceTable, table: Tokens.Table): boolean {
  const actual = table.header.map(cellText);
  return (
    actual.length === definition.fields.length && definition.fields.every(({ name }, index) => name === actual[index])
  );
}

export function checkEvidenceTable(contractId: string, definition: EvidenceTable, table: Tokens.Table) {
  const images: ImageEvidence[] = [];
  const errors: string[] = [];
  const report = (message: string) => errors.push(`Evidence contract "${contractId}/${definition.id}": ${message}`);
  if (!evidenceTableMatches(definition, table)) {
    report("Use the generated table columns exactly: " + definition.fields.map(({ name }) => name).join(" | ") + ".");
    return { images, errors };
  }
  if (table.rows.length < (definition.minRows ?? 1))
    report("Populate the evidence table with at least " + String(definition.minRows ?? 1) + " row(s).");
  for (const [index, row] of table.rows.entries()) {
    const values = new Map<string, FieldValue>();
    for (const [column, field] of definition.fields.entries()) {
      const value = fieldValue(field, row[column]);
      if (value === undefined) {
        report("Row " + String(index + 1) + " needs " + fieldInstruction(field) + ".");
      } else {
        values.set(field.name, value);
        if (value.image !== undefined) images.push(value.image);
      }
    }
    for (const group of definition.distinct ?? []) {
      const observed = group.flatMap((name) => {
        const result = values.get(name);
        return result === undefined ? [] : [result.value];
      });
      if (observed.length === group.length && new Set(observed).size !== group.length)
        report("Row " + String(index + 1) + " needs distinct values for " + group.join(", ") + ".");
    }
  }
  return { images, errors };
}
