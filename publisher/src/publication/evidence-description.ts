import { decodeHTMLStrict } from "entities";
import type { Token, Tokens } from "marked";
import type { TriggeredEvidenceContract } from "./evidence-paths.js";
import type { ReviewRevision } from "./review-model.js";

export function evidenceMarker(id: string, revision: ReviewRevision) {
  return `contract ${id} ${revision.diffBase} ${revision.head}`;
}

const headers = {
  ui: ["State", "After"],
  "ui-comparison": ["State", "Before", "After"],
  tui: ["Scenario", "Start", "End"],
  performance: ["Workload", "Metric", "Unit", "Before", "After", "Environment", "Reproduce"],
} as const;
const recordingHeaders = ["Scenario", "Recording"];

export function evidenceScaffold(contract: TriggeredEvidenceContract, revision: ReviewRevision): string {
  const columns = headers[contract.kind];
  const instruction = {
    ui: "Replace the After cell with a labeled HTTPS Markdown screenshot of the running candidate.",
    "ui-comparison":
      "Show the same running interface state at the merge base and head using distinct labeled HTTPS Markdown screenshots.",
    tui: "Show start/end of a terminal interaction using distinct labeled HTTPS Markdown screenshots, or use Scenario | Recording with a descriptive HTTPS Markdown link.",
    performance:
      "Compare finite numeric results for the same workload, metric and unit; identify the shared environment and reproducible command.",
  }[contract.kind];
  return [
    `<!-- ${instruction} -->\n`,
    `<!-- review:${evidenceMarker(contract.id, revision)} -->\n`,
    "| " + columns.join(" | ") + " |",
    "| " + columns.map(() => "---").join(" | ") + " |",
    "| " + columns.map(() => "").join(" | ") + " |",
  ].join("\n");
}

function inlineText(token: Token): string {
  if (is<Tokens.Text>(token, "text")) {
    return token.tokens === undefined ? decodeHTMLStrict(token.text) : token.tokens.map(inlineText).join("");
  }
  if (is<Tokens.Codespan>(token, "codespan") || is<Tokens.Escape>(token, "escape")) return token.text;
  if (
    is<Tokens.Strong>(token, "strong") ||
    is<Tokens.Em>(token, "em") ||
    is<Tokens.Del>(token, "del") ||
    is<Tokens.Link>(token, "link")
  )
    return token.tokens.map(inlineText).join("");
  return "";
}

function cellText(cell: Tokens.TableCell | undefined): string {
  return cell?.tokens.map(inlineText).join("").trim() ?? "";
}

function substantive(cell: Tokens.TableCell | undefined): boolean {
  const text = cellText(cell);
  return (
    /[\p{L}\p{N}]/u.test(text) &&
    !/^(?:tbd|todo|n\/?a|none|unknown|pending|placeholder|not available|replace me)$/iu.test(text)
  );
}

function finiteNumber(cell: Tokens.TableCell | undefined): boolean {
  const text = cellText(cell);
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

type Screenshot = { kind: "screenshot"; label: string; url: string };
function screenshot(cell: Tokens.TableCell | undefined): Screenshot | undefined {
  const image = cell?.tokens[0];
  if (cell?.tokens.length !== 1 || !is<Tokens.Image>(image, "image")) return undefined;
  const token = image;
  const label = /^Screenshot:\s*(.+)$/iu.exec(decodeHTMLStrict(token.text))?.[1]?.trim();
  const url = httpsUrl(token.href);
  if (url !== undefined && label !== undefined && (label.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) >= 2)
    return { kind: "screenshot", label, url };
  return undefined;
}

function recording(cell: Tokens.TableCell | undefined): boolean {
  const link = cell?.tokens[0];
  if (cell?.tokens.length !== 1 || !is<Tokens.Link>(link, "link")) return false;
  const token = link;
  return httpsUrl(token.href) !== undefined && /[\p{L}]/u.test(token.text) && !/^https?:/iu.test(token.text);
}

function sameHeaders(actual: string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((name, index) => name === expected[index]);
}

export function checkEvidenceTable(contract: TriggeredEvidenceContract, table: Tokens.Table) {
  const actual = table.header.map(cellText);
  const screenshots: Screenshot[] = [];
  const errors: string[] = [];
  const report = (message: string) => errors.push(`Evidence contract "${contract.id}": ${message}`);
  const recordingMode = contract.kind === "tui" && sameHeaders(actual, recordingHeaders);
  if (!recordingMode && !sameHeaders(actual, headers[contract.kind])) {
    report("Use the generated table columns exactly.");
    return { screenshots, errors };
  }
  if (table.rows.length === 0) report("Populate the evidence table with at least one scenario.");
  for (const row of table.rows) {
    if (row.length !== actual.length || !substantive(row[0])) {
      report("Name each affected state or workload and supply every column.");
      continue;
    }
    if (contract.kind === "performance") {
      if (
        !substantive(row[1]) ||
        !substantive(row[2]) ||
        !finiteNumber(row[3]) ||
        !finiteNumber(row[4]) ||
        !substantive(row[5]) ||
        !substantive(row[6])
      )
        report(
          "Supply a metric, unit, finite numeric before/after values, shared environment, and reproducible command for each workload.",
        );
      continue;
    }
    if (recordingMode) {
      if (!recording(row[1])) report("Supply a descriptive HTTPS Markdown recording link.");
      continue;
    }
    const first = screenshot(row[1]);
    const secondRequired = contract.kind !== "ui";
    const second = screenshot(row[2]);
    if (first === undefined || (secondRequired && (second === undefined || first.url === second.url))) {
      report(
        secondRequired
          ? "Supply two distinct labeled HTTPS Markdown screenshots (Screenshot: description) for each scenario."
          : "Supply a labeled HTTPS Markdown screenshot (Screenshot: description) for each state.",
      );
      continue;
    }
    screenshots.push(first);
    if (second !== undefined) screenshots.push(second);
  }
  return { screenshots, errors };
}
