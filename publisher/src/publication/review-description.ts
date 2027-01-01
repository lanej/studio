import { decodeHTMLStrict } from "entities";
import { lexer, type Token, type Tokens } from "marked";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { resolveReviewPlan } from "./review-model.js";
import type { ReviewTemplate } from "./review-definition.js";
import {
  checkEvidenceTable,
  evidenceMarker,
  evidenceScaffold,
  evidenceTableMatches,
} from "./evidence-description.js";
import { requirementLabel, satisfiesEvidence } from "./evidence-definition.js";

type Plan = ReturnType<typeof resolveReviewPlan>;

type Evidence = Plan["evidenceNeeded"][number]["kind"];

export function descriptionLimits(plan: Plan) {
  const { limits, scanning } = plan.reviewTemplate;
  return { ...limits, visibleMin: limits.visibleMin ?? 0, scanLead: scanning?.leadWords ?? null };
}

type Block = { token: Token; line?: number; section?: string; markers?: string[]; alert?: true };

type WritingLocation = Pick<Block, "line" | "section">;

type FoldSummary = { text: string; location: WritingLocation };

type WritingFinding = {
  code: string;
  message: string;
  line?: number;
  section?: string;
  words?: { actual: number; min: number; max: number };
};

const evidenceHeadings: Record<Exclude<Evidence, "screenshot" | "diagram">, string> = {
  example: "Example",
  compatibility: "Compatibility",
  recovery: "Recovery",
  boundary_test: "Authority boundary",
  runtime_check: "Runtime evidence",
};

type VisualKind = "image" | "screenshot" | "diagram" | "comparison";

const visualSchema = Type.Object(
  {
    kind: Type.Union([
      Type.Literal("image"),
      Type.Literal("screenshot"),
      Type.Literal("diagram"),
      Type.Literal("comparison"),
    ]),
    label: Type.String({ pattern: "\\S" }),
    url: Type.Optional(Type.String({ pattern: "^https://" })),
  },
  { additionalProperties: false },
);

function reviewQuestions(plan: Plan) {
  const groups = new Map<string, string[]>();
  for (const { finding, question } of plan.unresolved) {
    const label = normalizeLead(question);
    const ids = groups.get(label) ?? [];
    ids.push(finding);
    groups.set(label, ids);
  }

  return [...groups].flatMap(([question, findings]) => {
    const id = findings[0];
    return id === undefined ? [] : [{ question, findings, marker: "answer " + id }];
  });
}

export function descriptionContract(plan: Plan) {
  const questions = reviewQuestions(plan);
  const requiredVisualKinds = plan.evidenceNeeded.flatMap(({ kind }) =>
    kind === "screenshot" || kind === "diagram" ? [kind] : [],
  );
  const minVisuals = Math.max(
    requiredVisualKinds.length,
    plan.reviewTemplate.visual === "required" ? 1 : 0,
  );
  const paragraphs = requiredParagraphs(plan);

  return {
    questions,
    requiredVisualKinds,
    requiredParagraphs: paragraphs,
    evidenceContracts: plan.evidenceContracts,
    schema: Type.Object(
      {
        contractEvidence: Type.Object(
          Object.fromEntries(plan.evidenceContracts.map(({ id }) => [id, Type.Literal(true)])),
          { additionalProperties: false },
        ),
        opening: Type.String({ pattern: "\\S" }),
        visuals: Type.Array(visualSchema, {
          minItems: minVisuals,
          ...(requiredVisualKinds.length === 0
            ? {}
            : {
                allOf: requiredVisualKinds.map((kind) =>
                  Type.Array(visualSchema, { contains: Type.Object({ kind: Type.Literal(kind) }) }),
                ),
              }),
        }),
        support: Type.Object(
          Object.fromEntries(
            paragraphs
              .filter(({ marker }) => !marker.startsWith("section "))
              .map(({ marker }) => [marker, Type.String({ pattern: "\\S" })]),
          ),
          { additionalProperties: false },
        ),
        sections: Type.Object(
          Object.fromEntries(
            plan.reviewTemplate.sections.map(({ id, format }) => [
              id,
              Type.Object(
                {
                  kind:
                    format === "prose-or-table"
                      ? Type.Union([Type.Literal("prose"), Type.Literal("table")])
                      : Type.Literal(format),
                  text: Type.String({ pattern: "\\S" }),
                },
                { additionalProperties: false },
              ),
            ]),
          ),
          { additionalProperties: false },
        ),
        answers: Type.Object(
          Object.fromEntries(
            questions.flatMap(({ findings }) =>
              findings.map((id) => [id, Type.String({ pattern: "\\S" })]),
            ),
          ),
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
  };
}

function requiredParagraphs(plan: Plan) {
  const { decision, sections } = plan.reviewTemplate;

  return [
    ...(decision
      ? [{ marker: "decision", label: "Review decision", format: "prose" as const }]
      : []),
    ...sections.map(({ id, name, format }) => ({ marker: "section " + id, label: name, format })),
    ...plan.evidenceNeeded.flatMap(({ kind }) =>
      kind === "screenshot" || kind === "diagram"
        ? []
        : [
            {
              marker: "evidence " + kind,
              label: evidenceHeadings[kind],
              format: "prose-or-table" as const,
            },
          ],
    ),
  ];
}

export function descriptionTemplate(plan: Plan): string {
  const { limits, scanning, supporting, visual } = plan.reviewTemplate;
  const visible =
    limits.visibleMin === undefined
      ? `at most ${String(limits.visible)}`
      : `${String(limits.visibleMin)}–${String(limits.visible)}`;
  const parts = [
    `<!-- Open with the outcome and why it matters in ${String(limits.opening.min)}–${String(limits.opening.max)} words. Use ${visible} visible words. Link code or tests inline on the claim they support. -->`,
  ];
  const contract = descriptionContract(plan);
  if (scanning !== null) {
    const targets = [
      ...(scanning.blocks.includes("opening") ? ["the opening"] : []),
      ...(scanning.blocks.includes("marked_prose") ? ["each marked paragraph or callout"] : []),
    ].join(" and ");
    const { min, max } = scanning.leadWords;
    parts.push(
      `<!-- Start ${targets} with a bold ${String(min)}–${String(max)}-word phrase that carries the outcome, decision, or answer. Continue the sentence in regular text. For an evidence table, put the comparison cases in its first column. -->`,
    );
  }

  if (visual === "required" || contract.requiredVisualKinds.length > 0) {
    parts.push(
      "<!-- Put the scan-first visual here, after the opening. Prefix typed image alt text with Screenshot: or Diagram:. -->",
    );
  }

  for (const evidence of plan.evidenceContracts) {
    parts.push(evidenceScaffold(evidence, plan.revision));
  }

  for (const { marker, label, format } of contract.requiredParagraphs) {
    const shape =
      format === "prose"
        ? "a paragraph or callout"
        : format === "table"
          ? "a populated table"
          : "prose or a populated table";
    parts.push(
      `<!-- review:${marker} -->`,
      `<!-- Write the ${label.toLowerCase().replace(/--/gu, "—")} as ${shape}. -->`,
    );
  }
  for (const { marker, question } of contract.questions) {
    parts.push(
      `<!-- review:${marker} -->`,
      `<!-- Answer directly in prose. The question is: ${question.replace(/--/gu, "—")} -->`,
    );
  }
  parts.push(
    "<!-- Keep these markers hidden. Put multiple markers before one paragraph when it addresses them together. -->",
  );
  if (supporting === "gfm") {
    parts.push(
      "<!-- Use a GitHub callout for a material caveat, a table for a comparison, or a short fenced example when it helps the reviewer. -->",
    );
  }

  parts.push(
    "<!-- Keep machine detail at the end in <details> with a short <summary>. Count the summary in the visible word budget. Mermaid diagrams and folded content sit outside the budget. -->",
  );
  return parts.join("\n\n");
}

function is<T extends Tokens.Generic>(token: Token, type: T["type"]): token is T {
  return token.type === type;
}

function children(token: Token): Token[] {
  if (is<Tokens.List>(token, "list")) {
    return token.items;
  }

  if (is<Tokens.Table>(token, "table")) {
    return [token.header, ...token.rows].flat().flatMap((cell) => cell.tokens);
  }

  return "tokens" in token && Array.isArray(token.tokens) ? token.tokens : [];
}

function* descendants(tokens: Token[]): Generator<Token> {
  for (const token of tokens) {
    yield token;
    yield* descendants(children(token));
  }
}

function* locate(tokens: Token[], source: string, line?: number): Generator<Block> {
  let offset = 0;
  for (const token of tokens) {
    const start = line === undefined ? -1 : source.indexOf(token.raw, offset);
    if (start < 0 || line === undefined) {
      yield { token };
      continue;
    }

    line += source.slice(offset, start).split("\n").length - 1;
    yield { token, line };
    offset = start + token.raw.length;
    line += token.raw.split("\n").length - 1;
  }
}

function* writingNodes(block: Block): Generator<Block> {
  yield block;
  const source = is<Tokens.Blockquote>(block.token, "blockquote")
    ? block.token.text
    : block.token.raw;
  for (const child of locate(children(block.token), source, block.line)) {
    if (block.section !== undefined) {
      child.section = block.section;
    }

    yield* writingNodes(child);
  }
}

function visibleText(token: Token): string {
  if (is<Tokens.List>(token, "list")) {
    return token.items.map(visibleText).join(" ");
  }

  if (is<Tokens.Table>(token, "table")) {
    return [token.header, ...token.rows]
      .flat()
      .map(({ tokens }) => tokens.map(visibleText).join(""))
      .join(" ");
  }

  if (["image", "html", "code", "heading", "def"].includes(token.type)) {
    return "";
  }

  if (token.type === "br" || token.type === "space") {
    return " ";
  }

  if ("tokens" in token && Array.isArray(token.tokens)) {
    return token.tokens
      .map(visibleText)
      .join(["list_item", "blockquote"].includes(token.type) ? " " : "");
  }

  if (is<Tokens.Text>(token, "text")) {
    return decodeHTMLStrict(token.text);
  }

  if (is<Tokens.Codespan>(token, "codespan") || is<Tokens.Escape>(token, "escape")) {
    return token.text;
  }

  return "";
}

const wordSegmenter = new Intl.Segmenter("en", { granularity: "word" });

function wordCount(text: string): number {
  let count = 0;
  for (const segment of wordSegmenter.segment(text)) {
    if (segment.isWordLike === true) {
      count++;
    }
  }
  return count;
}

const boilerplate =
  /^(?:in this (?:pr|pull request|change)|this (?:pr|pull request|change|patch)|it is worth noting|please note|note that|for context)\b/iu;
const genericLink = /^(?:click here|here|link|read more|details|more info|see here)[.!]?$/iu;

function normalizeLead(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

const wordCharacter = /[\p{L}\p{N}]/u;

function* inlineRuns(
  tokens: Token[],
  bold = false,
): Generator<{ text: string; bold: boolean; hardBreak?: true }> {
  for (const token of tokens) {
    if (token.type === "image") {
      continue;
    }

    if (token.type === "br") {
      yield { text: " ", bold: false, hardBreak: true };
      continue;
    }

    const nested = children(token);
    if (nested.length > 0) {
      yield* inlineRuns(nested, bold || token.type === "strong");
    } else {
      yield { text: visibleText(token), bold };
    }
  }
}

function boldLeadWordCount(token: Tokens.Paragraph): number | undefined {
  const runs = [...inlineRuns(token.tokens)].filter(({ text }) => text !== "");
  const start = runs.findIndex(({ text, hardBreak }) => hardBreak || text.trim() !== "");
  if (runs[start]?.bold !== true) {
    return;
  }

  let end = start + 1;
  while (runs[end]?.bold === true) {
    end++;
  }
  const lead = runs
    .slice(start, end)
    .map(({ text }) => text)
    .join("");
  const tail = runs.slice(end);
  const continuation = tail.map(({ text }) => text).join("");
  const next = tail.find(({ text, hardBreak }) => hardBreak || wordCharacter.test(text));
  if (
    next === undefined ||
    next.bold ||
    next.hardBreak ||
    /[.!?:;—–-]$/u.test(lead.trimEnd()) ||
    /^[.!?:;—–-]/u.test(continuation.trimStart()) ||
    (/[\p{L}\p{N}]$/u.test(lead) && /^[\p{L}\p{N}]/u.test(continuation))
  ) {
    return;
  }

  return wordCount(lead);
}

function checkWriting(
  blocks: Block[],
  summaries: FoldSummary[],
  { limits, scanning }: ReviewTemplate,
) {
  const findings: WritingFinding[] = [];
  const seen = new Set<string>();
  let omitted = 0;
  const report = (
    code: string,
    message: string,
    location: WritingLocation | undefined,
    words?: WritingFinding["words"],
  ) => {
    const key = `${code}/${String(location?.line)}/${location?.section ?? ""}`;
    if (seen.has(key)) {
      return;
    }

    seen.add(key);
    if (findings.length === 30) {
      omitted++;
      return;
    }

    findings.push({
      code,
      message,
      ...(location?.line === undefined ? {} : { line: location.line }),
      ...(location?.section === undefined ? {} : { section: location.section }),
      ...(words === undefined ? {} : { words }),
    });
  };
  const checkWords = (
    code: string,
    location: WritingLocation | undefined,
    actual: number,
    min: number,
    max: number,
    fix: string,
  ) => {
    if (actual < min || actual > max) {
      report(
        code,
        `${fix} Found ${String(actual)} words. Expected ${min === 0 ? `at most ${String(max)}` : `${String(min)}–${String(max)}`}.`,
        location,
        { actual, min, max },
      );
    }
  };

  let visibleWords = 0;
  let overflow: WritingLocation | undefined;
  const addVisibleWords = (count: number, location: WritingLocation) => {
    visibleWords += count;
    if (visibleWords > limits.visible) {
      overflow ??= location;
    }
  };
  for (const [index, block] of blocks.entries()) {
    const count = wordCount(visibleText(block.token));
    addVisibleWords(count, block);
    if (index === 0 && isProse(block.token)) {
      checkWords(
        "opening_words",
        block,
        count,
        limits.opening.min,
        limits.opening.max,
        "State the outcome and why it matters in one compact paragraph.",
      );
    }

    const scanBlock =
      index === 0 ? "opening" : block.markers === undefined ? undefined : "marked_prose";
    const lead =
      block.alert === true
        ? children(block.token).find(({ type }) => type !== "space")
        : block.token;
    for (const node of writingNodes(block)) {
      const { token } = node;
      if (is<Tokens.Paragraph>(token, "paragraph")) {
        if (index !== 0 || token !== block.token) {
          checkWords(
            "paragraph_words",
            node,
            wordCount(visibleText(token)),
            0,
            block.markers?.some((marker) => marker.startsWith("answer ")) === true
              ? limits.listItemMax
              : limits.paragraphMax,
            "Split this paragraph by reader decision or fold supporting detail.",
          );
        }

        const [first, ...rest] = token.tokens;
        if (boilerplate.test(normalizeLead(visibleText(token)))) {
          report(
            "paragraph_lead",
            "Remove the lead-in. Start with the subject, outcome, or required action.",
            node,
          );
        } else if (rest.length === 0 && first?.type === "strong") {
          report(
            "paragraph_emphasis",
            "Bold the key phrase and continue the sentence in regular text.",
            node,
          );
        } else if (
          scanning !== null &&
          token === lead &&
          scanBlock !== undefined &&
          scanning.blocks.includes(scanBlock)
        ) {
          const words = boldLeadWordCount(token);
          if (words === undefined) {
            report(
              "scan_lead",
              "Start with a bold phrase that carries the outcome, decision, answer, or evidence. Continue the same sentence in regular text.",
              node,
            );
          } else {
            checkWords(
              "scan_lead_words",
              node,
              words,
              scanning.leadWords.min,
              scanning.leadWords.max,
              "Keep the opening bold phrase short enough to scan.",
            );
          }
        }
      }

      if (is<Tokens.ListItem>(token, "list_item")) {
        const text = token.tokens
          .filter(({ type }) => type !== "list")
          .map(visibleText)
          .join(" ")
          .trim();
        checkWords(
          "list_item_words",
          node,
          wordCount(text),
          0,
          limits.listItemMax,
          "Keep the bullet to one fact or action. Move supporting detail beside the claim or into a fold.",
        );
        if (boilerplate.test(normalizeLead(text))) {
          report(
            "list_item_lead",
            "Start the bullet with the affected subject or the action to take.",
            node,
          );
        }
      }

      if (is<Tokens.Link>(token, "link")) {
        const label = normalizeLead(visibleText(token));
        if (
          (label !== "" && genericLink.test(label)) ||
          /^(?:https?:\/\/|www\.)\S+$/iu.test(label)
        ) {
          report("link_label", "Name what the link shows, such as ‘Receipt replay results’.", node);
        }
      }
    }
  }
  for (const { text, location } of summaries) {
    addVisibleWords(wordCount(text), location);
  }
  const minimum = limits.visibleMin ?? 0;
  const belowMinimum = visibleWords < minimum;
  checkWords(
    "description_words",
    belowMinimum ? blocks[0] : overflow,
    visibleWords,
    minimum,
    limits.visible,
    belowMinimum
      ? "Add the outcome, decision, or evidence reviewers still need."
      : "Keep the visible description within the assessed level. Fold or link detail that reviewers can consult on demand.",
  );
  return { findings, omitted, visibleWords };
}

function isMermaidFence(token: Token): token is Tokens.Code & { lang: "mermaid" } {
  return is<Tokens.Code>(token, "code") && token.lang === "mermaid";
}

function tableLabel(table: Tokens.Table, columns: number): string | undefined {
  const text = (cell: Tokens.TableCell) => normalizeLead(cell.tokens.map(visibleText).join(""));
  const headers = table.header.map(text);
  const populated = table.rows
    .map((row) =>
      row.flatMap((cell, index) => {
        const header = headers[index];
        return header !== undefined && wordCount(header) > 0 && text(cell) !== "" ? [header] : [];
      }),
    )
    .find((labels) => new Set(labels.map((label) => label.toLowerCase())).size >= columns);
  return populated?.join(" / ");
}

function diagramLabel(token: Token): string | undefined {
  if (!isMermaidFence(token)) {
    return undefined;
  }

  const statements = token.text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("%%"));
  const directive = statements[0];
  if (
    directive !== undefined &&
    /^(?:flowchart|graph|sequenceDiagram|stateDiagram(?:-v2)?|classDiagram|erDiagram|xychart(?:-beta)?|gantt|pie|journey|timeline|mindmap|quadrantChart|sankey-beta|block-beta|architecture-beta|gitGraph)\b/u.test(
      directive,
    ) &&
    statements
      .slice(1)
      .some((line) =>
        /--|->|\w\s*[[{(]|^(?:participant|title|section|service|group|commit|branch|x-axis|y-axis|bar|line|root)\b|:\s*[\w"-]|^[^,]+,[^,]+,\s*[\d.]+$/u.test(
          line,
        ),
      )
  ) {
    return directive;
  }

  return undefined;
}

function scanVisuals(token: Token): { kind: VisualKind; label: string; url?: string }[] {
  if (is<Tokens.Paragraph>(token, "paragraph") && visibleText(token).trim() === "") {
    return [...descendants(token.tokens)].flatMap((image) => {
      if (!is<Tokens.Image>(image, "image")) {
        return [];
      }

      const url = URL.parse(image.href);
      if (url?.protocol !== "https:" || url.username !== "" || url.password !== "") {
        return [];
      }

      const alt = normalizeLead(decodeHTMLStrict(image.text));
      const category = /^(Screenshot|Diagram):\s*/iu.exec(alt);
      const label = category === null ? alt : alt.slice(category[0].length);
      if (wordCount(label) < 2) {
        return [];
      }

      const kind =
        category === null
          ? "image"
          : category[1]?.toLowerCase() === "diagram"
            ? "diagram"
            : "screenshot";
      return [{ kind, label, url: url.href }];
    });
  }

  const diagram = diagramLabel(token);
  if (diagram !== undefined) {
    return [{ kind: "diagram", label: diagram }];
  }

  if (is<Tokens.Table>(token, "table")) {
    const label = tableLabel(token, 2);
    if (label !== undefined) {
      return [{ kind: "comparison", label }];
    }
  }

  return [];
}

function isProse(token: Token): boolean {
  return (
    is<Tokens.Paragraph>(token, "paragraph") &&
    token.tokens.some((part) => part.type !== "link" && /[\p{L}\p{N}]/u.test(visibleText(part)))
  );
}

const alertDirective = /^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/u;

function normalizeAlert(block: Block): Block {
  const quote = block.token;
  if (!is<Tokens.Blockquote>(quote, "blockquote")) {
    return block;
  }

  const directive = alertDirective.exec(quote.text)?.[0];
  const first = quote.tokens[0];
  if (directive === undefined || first === undefined || !is<Tokens.Paragraph>(first, "paragraph")) {
    return block;
  }

  const [lead, ...rest] = first.tokens;
  if (lead === undefined || !is<Tokens.Text>(lead, "text")) {
    return block;
  }

  const prefix = alertDirective.exec(lead.text)?.[0];
  if (prefix === undefined) {
    return block;
  }

  const text = lead.text.slice(prefix.length);
  const inline =
    text === ""
      ? rest[0]?.type === "br"
        ? rest.slice(1)
        : rest
      : [{ ...lead, raw: lead.raw.slice(prefix.length), text }, ...rest];
  const paragraphs =
    inline.length === 0
      ? []
      : [{ ...first, raw: first.raw.slice(directive.length), tokens: inline }];

  return {
    ...block,
    alert: true,
    token: { ...quote, tokens: [...paragraphs, ...quote.tokens.slice(1)] },
  };
}

function isSupportingBlock(token: Token, table: boolean, visual: boolean): boolean {
  return (
    isProse(token) ||
    table ||
    visual ||
    token.type === "list" ||
    (token.type === "blockquote" && normalizeLead(visibleText(token)) !== "") ||
    (is<Tokens.Code>(token, "code") &&
      !isMermaidFence(token) &&
      token.codeBlockStyle !== "indented" &&
      token.text.trim() !== "")
  );
}

function visibleBlocks(body: string, errors: Set<string>) {
  let folded = false;
  let seenFold = false;
  const pending: string[] = [];
  const source = body.replace(/\r\n?/gu, "\n");
  const visible: Block[] = [];
  const summaries: FoldSummary[] = [];
  for (const block of locate(lexer(source), source, 1)) {
    const { token } = block;
    if (token.type === "space" || token.type === "def") {
      continue;
    }

    if (token.type === "html") {
      const html = token.raw.trim();
      if (/^<!--(?:(?!-->)[\s\S])*-->$/u.test(html)) {
        if (!folded && html.startsWith("<!-- review:")) {
          const marker =
            /^<!-- review:(decision|(?:answer|evidence|section) [a-z][a-z0-9_-]*|contract [a-z][a-z0-9_-]* [a-f0-9]{40}(?:[a-f0-9]{24})? [a-f0-9]{40}(?:[a-f0-9]{24})?(?: [a-z][a-z0-9_-]*)?) -->$/u.exec(
              html,
            )?.[1];
          if (marker === undefined) {
            errors.add("Copy the hidden review marker exactly from the template.");
          } else {
            pending.push(marker);
          }
        }

        continue;
      }

      const summary = folded
        ? undefined
        : /^<details>\n<summary>([^<>\n]+)<\/summary>$/u.exec(html)?.[1];
      if (summary !== undefined) {
        if (pending.length > 0) {
          errors.add("Put the marked paragraph before folded detail.");
        }

        pending.length = 0;
        summaries.push({
          text: decodeHTMLStrict(summary),
          location: block.line === undefined ? {} : { line: block.line + 1 },
        });
        folded = true;
        seenFold = true;
        continue;
      }

      if (folded && html === "</details>") {
        folded = false;
        continue;
      }

      errors.add(
        "Use Markdown and put machine details in a closed <details> block with a summary.",
      );
      continue;
    }

    if (folded) {
      continue;
    }

    if (seenFold) {
      errors.add("Keep folded details after the visible description.");
    }

    if (pending.length > 0) {
      block.markers = pending.splice(0);
    }

    visible.push(normalizeAlert(block));
  }
  if (folded) {
    errors.add("Close the machine details block.");
  }

  if (pending.length > 0) {
    errors.add("Put visible prose immediately after the review marker.");
  }

  return { blocks: visible, summaries };
}

export function checkReviewDescription(plan: Plan, body: string) {
  const template = plan.reviewTemplate;
  const errors = new Set<string>();
  const { blocks: located, summaries } = visibleBlocks(body, errors);
  const blocks = located.map(({ token }) => token);
  const opening = located[0];
  const openingText =
    opening === undefined || !isProse(opening.token)
      ? ""
      : normalizeLead(visibleText(opening.token));
  if (openingText === "") {
    errors.add("Start with a paragraph that explains the outcome and why it matters.");
  }

  if (opening?.markers !== undefined) {
    errors.add("Place review markers after the opening and visual.");
  }

  const contract = descriptionContract(plan);
  const expected = new Map([
    ...contract.requiredParagraphs.map((paragraph) => [paragraph.marker, paragraph] as const),
    ...contract.questions.map(
      ({ marker, question }) => [marker, { marker, label: question, format: "prose" }] as const,
    ),
  ]);
  const content = new Map<string, { kind: "prose" | "table"; text: string }>();
  const seenMarkers = new Set<string>();
  const visuals: ReturnType<typeof scanVisuals> = [];
  const expectedContracts = new Map(
    plan.evidenceContracts.map((item) => [evidenceMarker(item.id, plan.revision), item]),
  );
  const expectedTables = new Map(
    plan.evidenceContracts.flatMap((item) =>
      item.tables.map(
        (table) => [evidenceMarker(item.id, plan.revision, table.id), { item, table }] as const,
      ),
    ),
  );
  const validTables = new Map<string, Set<string>>();
  const contractEvidence = new Map<string, true>();
  let supporting = false;
  for (const block of located.slice(1)) {
    const { token, markers } = block;
    const artifacts = scanVisuals(token);
    const contractMarker = markers?.find((marker) => marker.startsWith("contract "));
    if (contractMarker !== undefined) {
      const explicit = expectedTables.get(contractMarker);
      const item = explicit?.item ?? expectedContracts.get(contractMarker);
      if (item === undefined) {
        errors.add(
          "Use the generated evidence contract marker with the current merge-base and head pins.",
        );
      } else if (seenMarkers.has(contractMarker) || markers?.length !== 1) {
        errors.add("Use each evidence contract marker once, on its own.");
      } else if (supporting || !is<Tokens.Table>(token, "table")) {
        errors.add(
          "Place the evidence contract " +
            item.id +
            " table immediately after the opening and before supporting prose.",
        );
      } else {
        seenMarkers.add(contractMarker);
        const matches =
          explicit === undefined
            ? item.tables.filter((table) => evidenceTableMatches(table, token))
            : [explicit.table];
        const definition = matches.length === 1 ? matches[0] : undefined;
        if (definition === undefined) {
          errors.add(
            "Evidence contract " + item.id + ": use a generated table marker and matching columns.",
          );
          continue;
        }

        const qualifiedMarker = evidenceMarker(item.id, plan.revision, definition.id);
        if (contractMarker !== qualifiedMarker && seenMarkers.has(qualifiedMarker)) {
          errors.add("Use each evidence contract table once.");
          continue;
        }

        seenMarkers.add(qualifiedMarker);
        const check = checkEvidenceTable(item.id, definition, token);
        for (const error of check.errors) {
          errors.add(error);
        }
        if (check.errors.length === 0) {
          const present = validTables.get(item.id) ?? new Set<string>();
          present.add(definition.id);
          validTables.set(item.id, present);
          visuals.push(...check.images, ...artifacts);
        }
      }

      continue;
    }

    if (!supporting && markers === undefined && artifacts.length > 0) {
      visuals.push(...artifacts);
      continue;
    }

    if (!supporting && template.decision && markers?.includes("decision") !== true) {
      errors.add("Put the marked review decision before supporting prose.");
    }

    supporting = true;
    const table = is<Tokens.Table>(token, "table") && tableLabel(token, 1) !== undefined;
    if (markers === undefined) {
      if (
        template.supporting === "marked-only" ||
        !isSupportingBlock(token, table, artifacts.length > 0)
      ) {
        errors.add(
          "Use concise prose or supporting Markdown after the opening and scan-first visual. Fold optional detail.",
        );
      }

      continue;
    }

    const [alertBody, ...alertRest] =
      block.alert === true ? children(token).filter(({ type }) => type !== "space") : [];
    const prose =
      isProse(token) || (alertBody !== undefined && alertRest.length === 0 && isProse(alertBody));
    let section: string | undefined;
    for (const marker of markers) {
      const field = expected.get(marker);
      if (field === undefined || seenMarkers.has(marker)) {
        errors.add(
          "Use each expected review marker once. Copy the markers from the generated template.",
        );
        continue;
      }

      const { label, format } = field;
      if (!(prose && format !== "table") && !(table && format !== "prose")) {
        const expectedBlock =
          format === "table"
            ? "a populated table"
            : format === "prose"
              ? "prose or a callout"
              : "prose, a callout, or a populated table";
        errors.add("Use " + expectedBlock + " for “" + label + "”.");
        continue;
      }

      seenMarkers.add(marker);
      section ??= label;
      const text = normalizeLead(visibleText(token));
      if (
        marker.startsWith("answer ") &&
        (text.toLowerCase() === label.toLowerCase() ||
          text.toLowerCase().startsWith(label.toLowerCase() + " "))
      ) {
        errors.add(
          "Start with the answer. The hidden marker already identifies the review question.",
        );
      }

      if (
        marker.startsWith("answer ") &&
        (wordCount(text) < 3 ||
          /^(?:tbd|todo|to be determined|not yet known|needs investigation)\b/iu.test(
            text.replace(/^[\p{P}\p{S}\s]+/u, ""),
          ))
      ) {
        continue;
      }

      content.set(marker, { kind: table ? "table" : "prose", text });
    }
    if (section !== undefined) {
      block.section = section;
    }
  }

  for (const token of descendants(blocks)) {
    if (token.type === "heading") {
      errors.add("Use paragraphs for review prose. Keep review labels in hidden markers.");
    }

    if (token.type === "html" && token.raw.trim().startsWith("<!-- review:")) {
      errors.add("Put review markers on their own lines immediately above the paragraph.");
    }

    if (token.type === "html" && !token.raw.trim().startsWith("<!--")) {
      errors.add("Keep raw HTML and nested details out of the visible description.");
    }

    if (isMermaidFence(token)) {
      if (diagramLabel(token) === undefined) {
        errors.add("Use a supported Mermaid diagram with visible content.");
      }

      continue;
    }

    if (
      is<Tokens.Code>(token, "code") &&
      (/^(?:json|jsonl|yaml|yml|log|xml)(?:\s|$)/iu.test(token.lang ?? "") ||
        token.text.split("\n").length > 12)
    ) {
      errors.add("Fold machine output and code blocks longer than 12 lines.");
    }
  }
  for (const { marker, label, format } of contract.requiredParagraphs) {
    const block = format === "table" ? "table" : "paragraph or evidence";
    if (!content.has(marker)) {
      errors.add(`Add the ${label.toLowerCase()} ${block} after its hidden marker.`);
    }
  }
  if (template.visual === "required" && visuals.length === 0) {
    errors.add(
      "Put a labeled screenshot, Mermaid graph or diagram, or comparison table immediately after the opening paragraph.",
    );
  }

  for (const kind of contract.requiredVisualKinds) {
    if (!visuals.some((visual) => visual.kind === kind)) {
      errors.add(
        `Place the required ${kind} after the opening paragraph. Label its image with the kind and what it shows.`,
      );
    }
  }
  const answers = Object.fromEntries(
    contract.questions.flatMap(({ marker, question, findings }) => {
      const answer = content.get(marker)?.text;
      if (answer !== undefined) {
        return findings.map((id) => [id, answer]);
      }

      errors.add(`Answer “${question}” in the visible paragraph after <!-- review:${marker} -->.`);
      return [];
    }),
  );
  const support = Object.fromEntries(
    contract.requiredParagraphs.flatMap(({ marker }) => {
      const paragraph = content.get(marker);

      return paragraph === undefined || marker.startsWith("section ")
        ? []
        : [[marker, paragraph.text]];
    }),
  );
  const sections = Object.fromEntries(
    template.sections.flatMap(({ id }) => {
      const section = content.get("section " + id);
      return section === undefined ? [] : [[id, section]];
    }),
  );
  for (const { id, require } of plan.evidenceContracts) {
    const present = validTables.get(id) ?? new Set<string>();
    if (satisfiesEvidence(require, present)) {
      contractEvidence.set(id, true);
    } else {
      errors.add(
        "Add the required evidence contract table for " +
          id +
          ": " +
          requirementLabel(require) +
          ". Satisfied: " +
          (present.size === 0 ? "none" : [...present].join(", ")) +
          ".",
      );
    }
  }
  const structuredDescription = {
    opening: openingText,
    visuals,
    answers,
    support,
    sections,
    contractEvidence: Object.fromEntries(contractEvidence),
  };
  if (errors.size === 0 && !Check(contract.schema, structuredDescription)) {
    errors.add("The description does not match the assessed review contract.");
  }

  const writing = checkWriting(located, summaries, template);
  const messages = writing.findings.map(({ line, section, message }) => {
    const location = [line === undefined ? "" : `Line ${String(line)}`, section ?? ""]
      .filter(Boolean)
      .join(" · ");
    return location === "" ? message : `${location}. ${message}`;
  });

  return {
    valid: errors.size === 0 && writing.findings.length === 0,
    visibleWords: writing.visibleWords,
    structuredDescription,
    satisfiedEvidenceTables: Object.fromEntries(
      [...validTables].map(([id, tables]) => [id, [...tables]]),
    ),
    errors: [...errors, ...messages],
    writingFindings: writing.findings,
    omittedWritingFindings: writing.omitted,
  };
}
