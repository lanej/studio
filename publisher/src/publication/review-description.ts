import { decodeHTMLStrict } from "entities";
import { lexer, type Token, type Tokens } from "marked";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { resolveReviewPlan } from "./review-model.js";

type Plan = ReturnType<typeof resolveReviewPlan>;
type Evidence = Plan["evidenceNeeded"][number]["kind"];

const wordBudgets = {
  brief: { visible: 90, section: 55 },
  focused: { visible: 220, section: 95 },
  consequential: { visible: 420, section: 145 },
} as const;

export function descriptionLimits(level: Plan["level"]) {
  return { opening: { min: 6, max: 45 }, paragraphMax: 60, listItemMax: 32, ...wordBudgets[level] };
}

type Block = { token: Token; line?: number; section?: string };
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
const questionSection = "Review questions";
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
  return [...groups].map(([question, findings]) => ({ question, findings }));
}

export function descriptionContract(plan: Plan) {
  const questions = reviewQuestions(plan);
  const requiredVisualKinds = plan.evidenceNeeded.flatMap(({ kind }) =>
    kind === "screenshot" || kind === "diagram" ? [kind] : [],
  );
  const minVisuals = Math.max(requiredVisualKinds.length, plan.level === "brief" ? 0 : 1);
  return {
    questions,
    requiredVisualKinds,
    requiredSections: sections(plan),
    schema: Type.Object(
      {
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
        answers: Type.Object(
          Object.fromEntries(
            questions.flatMap(({ findings }) => findings.map((id) => [id, Type.String({ pattern: "\\S" })])),
          ),
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
  };
}

function sections(plan: Plan) {
  const names = plan.level === "consequential" ? ["Review decision"] : [];
  const evidence = plan.evidenceNeeded.flatMap(({ kind }) =>
    kind === "screenshot" || kind === "diagram" ? [] : [evidenceHeadings[kind]],
  );
  if (plan.level === "focused" && plan.evidenceNeeded.length === 0 && plan.unresolved.length === 0)
    names.push("Review focus");
  if (plan.unresolved.length > 0) names.push(questionSection);
  return [...names, ...evidence];
}

export function descriptionTemplate(plan: Plan): string {
  const limits = descriptionLimits(plan.level);
  const parts = [
    `<!-- Open with the outcome and why it matters in ${String(limits.opening.min)}–${String(limits.opening.max)} words.`,
    `Lead each paragraph and bullet with the subject or action. Use descriptive link labels.`,
    `Use at most ${String(limits.visible)} visible words and ${String(limits.section)} words per section. -->`,
  ];
  const contract = descriptionContract(plan);
  if (plan.level !== "brief" || contract.requiredVisualKinds.length > 0)
    parts.push(
      "<!-- Put the scan-first visual here, after the opening. Use a labeled screenshot, Mermaid graph or diagram, or comparison table. " +
        (contract.requiredVisualKinds.length === 0
          ? ""
          : "Required kinds: " +
            contract.requiredVisualKinds.join(", ") +
            ". Prefix typed image alt text with Screenshot: or Diagram:. ") +
        "-->",
    );
  for (const name of sections(plan)) {
    parts.push("## " + name);
    if (name === questionSection)
      parts.push(
        contract.questions
          .map(({ question }) => `- **${question.replace(/[\\\x60*_{}[\]<>~&]/gu, "\\$&")}** <!-- Answer here. -->`)
          .join("\n"),
      );
    else parts.push("<!-- Include the reviewer decision or the evidence that supports it. -->");
  }
  parts.push(
    "<!-- Put optional long logs or machine data at the end in collapsed details with a descriptive summary. -->",
  );
  return parts.join("\n\n");
}

function is<T extends Tokens.Generic>(token: Token, type: T["type"]): token is T {
  return token.type === type;
}

function children(token: Token): Token[] {
  if (is<Tokens.List>(token, "list")) return token.items;
  if (is<Tokens.Table>(token, "table")) return [token.header, ...token.rows].flat().flatMap((cell) => cell.tokens);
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
  for (const child of locate(children(block.token), block.token.raw, block.line)) {
    if (block.section !== undefined) child.section = block.section;
    yield* writingNodes(child);
  }
}

function visibleText(token: Token): string {
  if (is<Tokens.List>(token, "list")) return token.items.map(visibleText).join(" ");
  if (is<Tokens.Table>(token, "table"))
    return [token.header, ...token.rows]
      .flat()
      .map(({ tokens }) => tokens.map(visibleText).join(""))
      .join(" ");
  if (["image", "html", "code", "heading", "def"].includes(token.type)) return "";
  if (token.type === "br" || token.type === "space") return " ";
  if ("tokens" in token && Array.isArray(token.tokens))
    return token.tokens.map(visibleText).join(["list_item", "blockquote"].includes(token.type) ? " " : "");
  if (is<Tokens.Text>(token, "text")) return decodeHTMLStrict(token.text);
  if (is<Tokens.Codespan>(token, "codespan") || is<Tokens.Escape>(token, "escape")) return token.text;
  return "";
}

const wordSegmenter = new Intl.Segmenter("en", { granularity: "word" });
function wordCount(text: string): number {
  let count = 0;
  for (const segment of wordSegmenter.segment(text)) if (segment.isWordLike === true) count++;
  return count;
}

const boilerplate =
  /^(?:in this (?:pr|pull request|change)|this (?:pr|pull request|change|patch)|it is worth noting|please note|note that|for context)\b/iu;
const genericLink = /^(?:click here|here|link|read more|details|more info|see here)[.!]?$/iu;

function normalizeLead(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function checkWriting(blocks: Block[], level: Plan["level"]) {
  const limits = descriptionLimits(level);
  const findings: WritingFinding[] = [];
  const seen = new Set<string>();
  let omitted = 0;
  const report = (code: string, message: string, block: Block | undefined, words?: WritingFinding["words"]) => {
    const key = `${code}/${String(block?.line)}/${block?.section ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (findings.length === 30) {
      omitted++;
      return;
    }
    findings.push({
      code,
      message,
      ...(block?.line === undefined ? {} : { line: block.line }),
      ...(block?.section === undefined ? {} : { section: block.section }),
      ...(words === undefined ? {} : { words }),
    });
  };
  const checkWords = (
    code: string,
    block: Block | undefined,
    actual: number,
    min: number,
    max: number,
    fix: string,
  ) => {
    if (actual < min || actual > max)
      report(
        code,
        `${fix} Found ${String(actual)} words. Expected ${min === 0 ? `at most ${String(max)}` : `${String(min)}–${String(max)}`}.`,
        block,
        { actual, min, max },
      );
  };

  let visibleWords = 0;
  let overflow: Block | undefined;
  const sectionWords = new Map<string, { total: number; overflow?: Block }>();
  for (const [index, block] of blocks.entries()) {
    const text = visibleText(block.token);
    const count = wordCount(text);
    visibleWords += count;
    if (visibleWords > limits.visible) overflow ??= block;
    if (block.section !== undefined) {
      const current = sectionWords.get(block.section) ?? { total: 0 };
      current.total += count;
      if (current.total > limits.section) current.overflow ??= block;
      sectionWords.set(block.section, current);
    }
    if (index === 0 && isProse(block.token))
      checkWords(
        "opening_words",
        block,
        count,
        limits.opening.min,
        limits.opening.max,
        "State the outcome and why it matters in one compact paragraph.",
      );

    for (const node of writingNodes(block)) {
      const { token } = node;
      if (is<Tokens.Paragraph>(token, "paragraph") && node.section !== questionSection) {
        if (index !== 0 || token !== block.token)
          checkWords(
            "paragraph_words",
            node,
            wordCount(visibleText(token)),
            0,
            limits.paragraphMax,
            "Split this paragraph by reader decision or fold supporting detail.",
          );
        if (boilerplate.test(normalizeLead(visibleText(token))))
          report("paragraph_lead", "Remove the lead-in. Start with the subject, outcome, or required action.", node);
        if (token.tokens.length === 1 && token.tokens[0]?.type === "strong")
          report(
            "paragraph_emphasis",
            "Bold the key fact or label and put the rest of the paragraph in regular text.",
            node,
          );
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
          wordCount(node.section === questionSection ? (questionAnswer(token)?.answer ?? text) : text),
          0,
          limits.listItemMax,
          "Keep the bullet to one fact or action. Move supporting detail beside the claim or into a fold.",
        );
        if (
          boilerplate.test(
            normalizeLead(node.section === questionSection ? (questionAnswer(token)?.answer ?? text) : text),
          )
        )
          report("list_item_lead", "Start the bullet with the affected subject or the action to take.", node);
      }
      if (is<Tokens.Link>(token, "link")) {
        const label = normalizeLead(visibleText(token));
        if ((label !== "" && genericLink.test(label)) || /^(?:https?:\/\/|www\.)\S+$/iu.test(label))
          report("link_label", "Name what the link shows, such as ‘Receipt replay results’.", node);
      }
    }
  }
  for (const { total, overflow: sectionOverflow } of sectionWords.values())
    checkWords(
      "section_words",
      sectionOverflow,
      total,
      0,
      limits.section,
      "Keep the section’s conclusion and essential evidence visible. Fold or link supporting details.",
    );
  checkWords(
    "description_words",
    overflow,
    visibleWords,
    0,
    limits.visible,
    "Keep the visible description within the assessed level. Fold or link detail that reviewers can consult on demand.",
  );
  return { findings, omitted, visibleWords };
}

function isDiagram(token: Token): boolean {
  return is<Tokens.Code>(token, "code") && token.lang === "mermaid" && token.text.trim() !== "";
}

function comparisonLabel(table: Tokens.Table): string | undefined {
  const text = (cell: Tokens.TableCell) => normalizeLead(cell.tokens.map(visibleText).join(""));
  const headers = table.header.map(text);
  const populated = table.rows
    .map((row) =>
      row.flatMap((cell, index) => {
        const header = headers[index];
        return header !== undefined && wordCount(header) > 0 && text(cell) !== "" ? [header] : [];
      }),
    )
    .find((labels) => new Set(labels.map((label) => label.toLowerCase())).size >= 2);
  return populated?.join(" / ");
}

function scanVisuals(token: Token): { kind: VisualKind; label: string; url?: string }[] {
  if (is<Tokens.Paragraph>(token, "paragraph") && visibleText(token).trim() === "")
    return [...descendants(token.tokens)].flatMap((image) => {
      if (!is<Tokens.Image>(image, "image")) return [];
      const url = URL.parse(image.href);
      if (url?.protocol !== "https:" || url.username !== "" || url.password !== "") return [];
      const alt = normalizeLead(decodeHTMLStrict(image.text));
      const category = /^(Screenshot|Diagram):\s*/iu.exec(alt);
      const label = category === null ? alt : alt.slice(category[0].length);
      if (wordCount(label) < 2) return [];
      const kind = category === null ? "image" : category[1]?.toLowerCase() === "diagram" ? "diagram" : "screenshot";
      return [{ kind, label, url: url.href }];
    });
  if (isDiagram(token) && is<Tokens.Code>(token, "code")) {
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
    )
      return [{ kind: "diagram", label: directive }];
  }
  if (is<Tokens.Table>(token, "table")) {
    const label = comparisonLabel(token);
    if (label !== undefined) return [{ kind: "comparison", label }];
  }
  return [];
}

function questionAnswer(item: Tokens.ListItem) {
  const first = item.tokens[0];
  if (
    item.tokens.length !== 1 ||
    first === undefined ||
    !(is<Tokens.Text>(first, "text") || is<Tokens.Paragraph>(first, "paragraph"))
  )
    return;
  const inline = first.tokens ?? [];
  const label = inline[0];
  if (label === undefined || !is<Tokens.Strong>(label, "strong")) return;
  return {
    question: normalizeLead(visibleText(label)),
    answer: normalizeLead(inline.slice(1).map(visibleText).join("")),
  };
}

function collectAnswers(questions: ReturnType<typeof reviewQuestions>, blocks: Token[], errors: Set<string>) {
  const expected = new Map(questions.map(({ question, findings }) => [question, findings]));
  const received = new Map<string, string>();
  for (const block of blocks) {
    if (!is<Tokens.List>(block, "list") || block.ordered) {
      errors.add("Use one bullet per review question. Start with the exact question in bold, followed by its answer.");
      continue;
    }
    for (const item of block.items) {
      const entry = questionAnswer(item);
      if (entry === undefined || !expected.has(entry.question) || received.has(entry.question)) {
        errors.add("Answer each exact review question once. Copy its bold label from the generated template.");
        continue;
      }
      received.set(entry.question, entry.answer);
    }
  }
  return Object.fromEntries(
    questions.flatMap(({ question, findings }) => {
      const answer = received.get(question);
      if (
        answer === undefined ||
        wordCount(answer) < 3 ||
        /^(?:tbd|todo|to be determined|not yet known|needs investigation)\b/iu.test(
          answer.replace(/^[\p{P}\p{S}\s]+/u, ""),
        )
      ) {
        errors.add(
          `Answer the review question “${question}” in the visible description. State the finding or what the evidence establishes.`,
        );
        return [];
      }
      return findings.map((id) => [id, answer]);
    }),
  );
}

function isProse(token: Token): boolean {
  return (
    is<Tokens.Paragraph>(token, "paragraph") &&
    token.tokens.some((part) => part.type !== "link" && /[\p{L}\p{N}]/u.test(visibleText(part)))
  );
}

function visibleBlocks(body: string, errors: Set<string>): Block[] {
  let folded = false;
  let seenFold = false;
  const source = body.replace(/\r\n?/gu, "\n");
  const visible: Block[] = [];
  for (const block of locate(lexer(source), source, 1)) {
    const { token } = block;
    if (token.type === "space" || token.type === "def") continue;
    if (token.type === "html") {
      const html = token.raw.trim();
      if (/^<!--(?:(?!-->)[\s\S])*-->$/u.test(html)) continue;
      if (!folded && /^<details>\n<summary>[^<>\n]+<\/summary>$/u.test(html)) {
        folded = true;
        seenFold = true;
        continue;
      }
      if (folded && html === "</details>") {
        folded = false;
        continue;
      }
      errors.add("Use Markdown and put machine details in a closed <details> block with a summary.");
      continue;
    }
    if (folded) continue;
    if (seenFold) errors.add("Keep folded details after the visible description.");
    visible.push(block);
  }
  if (folded) errors.add("Close the machine details block.");
  return visible;
}

export function checkReviewDescription(plan: Plan, body: string) {
  const errors = new Set<string>();
  const located = visibleBlocks(body, errors);
  const blocks = located.map(({ token }) => token);
  const opening = blocks[0];
  const openingText = opening === undefined || !isProse(opening) ? "" : normalizeLead(visibleText(opening));
  if (openingText === "") errors.add("Start with a paragraph that explains the outcome and why it matters.");

  const required = sections(plan);
  const content = new Map<string, Token[]>();
  let section: Token[] | undefined;
  let sectionName: string | undefined;
  const visuals: ReturnType<typeof scanVisuals> = [];
  for (const block of located.slice(1)) {
    const { token } = block;
    if (is<Tokens.Heading>(token, "heading")) {
      const name = token.text.trim();
      if (plan.level === "consequential" && content.size === 0 && name !== "Review decision")
        errors.add("Put ## Review decision before the supporting sections.");
      if (token.depth !== 2 || !required.includes(name) || content.has(name))
        errors.add("Use each required level-two section once. Keep extra detail folded or linked.");
      section = [];
      content.set(name, section);
      sectionName = name;
      continue;
    }
    if (sectionName !== undefined) block.section = sectionName;
    if (section !== undefined) section.push(token);
    else {
      const artifacts = scanVisuals(token);
      if (artifacts.length === 0)
        errors.add("Keep the opening to one paragraph. Put the scan-first visual before the supporting sections.");
      else visuals.push(...artifacts);
    }
  }

  const topLevelHeadings = new Set(blocks.filter((token) => token.type === "heading"));
  for (const token of descendants(blocks)) {
    if (token.type === "heading" && !topLevelHeadings.has(token))
      errors.add("Use headings only for required top-level sections. Put supporting labels in the prose.");
    if (token.type === "html" && !token.raw.trim().startsWith("<!--"))
      errors.add("Keep raw HTML and nested details out of the visible description.");
    if (
      is<Tokens.Code>(token, "code") &&
      !isDiagram(token) &&
      (/^(?:json|jsonl|yaml|yml|log|xml)(?:\s|$)/iu.test(token.lang ?? "") || token.text.split("\n").length > 12)
    )
      errors.add("Fold machine output and code blocks longer than 12 lines.");
  }
  for (const name of required) {
    if (name === questionSection) continue;
    const evidence = content.get(name) ?? [];
    if (evidence.some((token) => isProse(token) || ["list", "table"].includes(token.type))) continue;
    errors.add("Supply visible content under ## " + name + ".");
  }
  const contract = descriptionContract(plan);
  if (plan.level !== "brief" && visuals.length === 0)
    errors.add(
      "Put a labeled screenshot, Mermaid graph or diagram, or comparison table immediately after the opening paragraph.",
    );
  for (const kind of contract.requiredVisualKinds)
    if (!visuals.some((visual) => visual.kind === kind))
      errors.add(
        `Place the required ${kind} after the opening paragraph. Label its image with the kind and what it shows.`,
      );
  const answers = collectAnswers(contract.questions, content.get(questionSection) ?? [], errors);
  const structuredDescription = { opening: openingText, visuals, answers };
  if (errors.size === 0 && !Check(contract.schema, structuredDescription))
    errors.add("The description does not match the assessed review contract.");
  const writing = checkWriting(located, plan.level);
  const messages = writing.findings.map(({ line, section, message }) => {
    const location = [line === undefined ? "" : `Line ${String(line)}`, section ?? ""].filter(Boolean).join(" · ");
    return location === "" ? message : `${location}. ${message}`;
  });
  return {
    valid: errors.size === 0 && writing.findings.length === 0,
    visibleWords: writing.visibleWords,
    structuredDescription,
    errors: [...errors, ...messages],
    writingFindings: writing.findings,
    omittedWritingFindings: writing.omitted,
  };
}
