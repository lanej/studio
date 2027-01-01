import { createHash } from "node:crypto";
import { slug } from "github-slugger";
import { z } from "zod";
import type { ReasoningLevel } from "../config.ts";
import { Lexer, type Token } from "marked";
import { authoringGaps, specDraft } from "../socrates/spec.ts";
import { draftSchema } from "./plan.ts";

interface Block {
  token: Token;
  where: string;
}

function fail(where: string, message: string): never {
  throw new Error(`${where} — ${message}`);
}

// Only top-level blocks have structural meaning. Examples in quotes and fences are prose.
function document(file: string, source: string, sections: string[]) {
  const groups = new Map<string, Block[]>();
  let group: Block[] = [];
  let line = 1;
  let title = false;
  const headings = new Set<string>();
  const text = source.replaceAll(/\r\n?/gu, "\n");
  let offset = 0;
  for (const token of Lexer.lex(text)) {
    const start = text.indexOf(token.raw, offset);
    if (start >= offset) {
      line += text.slice(offset, start).split("\n").length - 1;
    }

    const where = `${file}:${String(line)}`;
    offset = Math.max(offset, start) + token.raw.length;
    line += token.raw.split("\n").length - 1;
    if (token.type === "space") {
      continue;
    }

    if (token.type === "heading") {
      const fragment = slug(String(token.text));
      if (fragment === "" || headings.has(fragment)) {
        fail(where, `Use a distinct heading. The link #${fragment} is empty or ambiguous`);
      }

      headings.add(fragment);
    }

    if (!title) {
      if (token.type !== "heading" || token.depth !== 1) {
        fail(where, "Start with a # title");
      }

      title = true;
      groups.set("", group);
    } else if (token.type === "heading" && token.depth === 2) {
      const name = String(token.text);
      if (!sections.includes(name) || groups.has(name)) {
        fail(where, `Unknown or duplicate section ${name}`);
      }

      group = [];
      groups.set(name, group);
    } else {
      if (token.type === "heading" && (token.depth !== 3 || group === groups.get(""))) {
        fail(where, "Unexpected heading");
      }

      group.push({ token, where });
    }
  }

  function required(name: string) {
    const blocks = groups.get(name);
    if (!blocks || blocks.length === 0) {
      return fail(file, `Add ${name === "" ? "introductory prose" : `## ${name}`}`);
    }

    return blocks;
  }

  return {
    intro: required("")
      .map((b) => b.token.raw.trim())
      .join("\n\n"),
    required,
    groups,
  };
}

function bullets(blocks: Block[], where: string) {
  const token = blocks[0]?.token;
  if (blocks.length !== 1 || token?.type !== "list") {
    return fail(where, "Supply a bullet list");
  }

  return z
    .array(z.object({ text: z.string() }))
    .parse(token.items)
    .map(({ text }) => (text.trim() === "" ? fail(where, "Empty list item") : text.trim()));
}

function entries(blocks: Block[], labels: string[]) {
  const result = [];
  for (let i = 0; i < blocks.length; ) {
    const heading = blocks[i++];
    if (!heading) {
      break;
    }

    if (heading.token.type !== "heading" || heading.token.depth !== 3) {
      return fail(heading.where, "Start each entry with ### and a descriptive title");
    }

    const title = String(heading.token.text);
    if (/[<>]/u.test(title)) {
      fail(heading.where, "Use a plain heading without HTML tags");
    }

    const key = slug(title);
    const where = `${heading.where} · ${title}`;
    const prose: string[] = [];
    const fields = new Map<string, Block>();
    let acceptance: string[] = [];
    while (i < blocks.length && blocks[i]?.token.type !== "heading") {
      const block = blocks[i++];
      if (!block) {
        break;
      }

      const raw = block.token.raw.trim();
      const label =
        block.token.type === "paragraph" ? /^\*\*([^*]+)\*\*(?:\s|$)/u.exec(raw)?.[1] : undefined;
      if (label === undefined) {
        if (fields.size > 0 || raw.startsWith("**")) {
          fail(block.where, `${title} · Separate labeled fields with blank lines`);
        }

        prose.push(raw);
        continue;
      }

      if (!labels.includes(label) || fields.has(label)) {
        fail(block.where, `${title} · Unknown or repeated field ${label}`);
      }

      if (/\n\s*\*\*/u.test(raw)) {
        fail(block.where, "Separate labeled fields with blank lines");
      }

      fields.set(label, block);
      if (label === "Acceptance") {
        if (raw !== "**Acceptance**") {
          fail(block.where, "List acceptance cases below **Acceptance**");
        }

        acceptance = bullets(blocks.slice(i, i + 1), `${where} · Acceptance`);
        i++;
      } else if (raw === `**${label}**`) {
        fail(block.where, `Empty ${label}`);
      }
    }
    if (prose.length === 0) {
      fail(where, "Add a description before the fields");
    }

    const field = (name: string) => fields.get(name) ?? fail(where, `Add **${name}**`);
    const value = (name: string) =>
      field(name)
        .token.raw.trim()
        .slice(name.length + 4)
        .trim();

    function values(name: string, prefix?: string) {
      const block = field(name);
      const items: string[] = [];
      if (block.token.type !== "paragraph" || block.token.tokens?.[0]?.type !== "strong") {
        fail(block.where, "Use a bold field label");
      }

      for (const part of block.token.tokens.slice(1)) {
        if (part.type === "text" && /^[,\s]*$/u.test(part.raw)) {
          continue;
        }

        if (prefix === undefined && part.type === "codespan") {
          items.push(String(part.text));
        } else if (
          prefix !== undefined &&
          part.type === "link" &&
          String(part.href).startsWith(prefix) &&
          String(part.text).trim() !== ""
        ) {
          items.push(String(part.href).slice(prefix.length));
        } else {
          fail(
            block.where,
            `${where} · Use ${prefix === undefined ? "inline code" : `links to ${prefix}`} for ${name}`,
          );
        }
      }
      if (items.length === 0 || new Set(items).size !== items.length) {
        fail(block.where, `Supply distinct values for ${name}`);
      }

      return items;
    }

    result.push({
      key,
      title,
      where,
      body: prose.join("\n\n"),
      fields,
      field,
      value,
      values,
      acceptance,
    });
  }
  return result;
}

// Runtime keys have a narrower alphabet and a 32-character limit. Links always use the full heading.
function taskKey(fragment: string) {
  if (/^[a-z][a-z0-9-]{0,31}$/u.test(fragment) && fragment !== "root") {
    return fragment;
  }

  return `task-${createHash("sha256").update(fragment).digest("hex").slice(0, 24)}`;
}

export function parseMorrisSpec(source: string) {
  const doc = document("spec.md", source, [
    "Scope",
    "Requirements",
    "Decisions",
    "Blocking questions",
  ]);
  const requirementIds = new Map<string, string>();
  const requirements = entries(doc.required("Requirements"), ["Acceptance"]).map((entry, index) => {
    const id = `R${String(index + 1)}`;
    requirementIds.set(entry.key, id);
    entry.field("Acceptance");

    return {
      id,
      outcome: entry.body,
      acceptance:
        entry.acceptance.length === 1
          ? entry.acceptance[0]
          : entry.acceptance.map((item) => `- ${item}`).join("\n"),
    };
  });
  const choices = entries(doc.groups.get("Decisions") ?? [], [
    "Why",
    "Uncertainty",
    "Basis",
    "Status",
    "Supersedes",
    "Pull requests",
    "Merge",
    "Publish",
  ]);
  const decisionIds = new Map(choices.map((entry, index) => [entry.key, `D${String(index + 1)}`]));
  const decisions = choices.map((entry) => {
    const prior = entry.fields.has("Supersedes") ? entry.values("Supersedes", "#") : [];
    const supersedes = prior[0] === undefined ? undefined : decisionIds.get(prior[0]);
    if (prior.length > 1 || (prior.length === 1 && supersedes === undefined)) {
      fail(entry.where, "Supersedes must link to one earlier decision");
    }

    return {
      id: decisionIds.get(entry.key),
      decision: entry.body,
      evidence: entry.value("Why"),
      uncertainty: entry.value("Uncertainty"),
      basis: entry.fields.has("Basis") ? entry.value("Basis") : "decided",
      disposition: entry.fields.has("Status") ? entry.value("Status") : "resolved",
      ...(supersedes === undefined ? {} : { supersedes }),
    };
  });
  const policies = choices.filter((entry) => entry.fields.has("Pull requests"));
  const policy = policies[0];
  if (
    policies.length > 1 ||
    choices.some(
      (entry) => entry !== policy && (entry.fields.has("Merge") || entry.fields.has("Publish")),
    )
  ) {
    fail("spec.md · Decisions", "Keep delivery fields only on the current delivery decision");
  }

  const questions = doc.groups.get("Blocking questions");
  const publish =
    policy?.fields.has("Publish") === true ? policy.values("Publish", "plan.md#") : undefined;
  const draft = specDraft.parse({
    objective: doc.intro,
    scope: bullets(doc.required("Scope"), "spec.md · Scope"),
    requirements,
    decisions,
    blockingQuestions: questions ? bullets(questions, "spec.md · Blocking questions") : [],
    ...(policy
      ? {
          deliveryPolicy: {
            decisionId: decisionIds.get(policy.key),
            pullRequests: policy.value("Pull requests").toLowerCase(),
            ...(publish ? { publish: publish.map(taskKey) } : {}),
            ...(policy.fields.has("Merge") ? { merge: policy.value("Merge") } : {}),
          },
        }
      : {}),
  });
  const gaps = authoringGaps(draft);
  if (gaps.length > 0) {
    fail("spec.md", gaps.join("\n"));
  }

  return { draft, requirementIds, publish };
}

export function parseMorrisPlan(
  source: string,
  spec: ReturnType<typeof parseMorrisSpec>,
  defaultReasoning: ReasoningLevel,
) {
  const doc = document("plan.md", source, ["Tasks"]);
  const tasks = entries(doc.required("Tasks"), [
    "Covers",
    "After",
    "Owns",
    "Done when",
    "Verify",
    "Worker",
    "Hold",
  ]);
  const keys = new Set(tasks.map((t) => t.key));
  for (const target of spec.publish ?? []) {
    if (!keys.has(target)) {
      fail("spec.md · Publish", `No task matches plan.md#${target}`);
    }
  }

  return draftSchema.parse({
    summary: doc.intro,
    tasks: tasks.map((t) => {
      const covers = t.values("Covers", "spec.md#");
      const after = t.fields.has("After") ? t.values("After", "#") : [];
      const requirements = covers.map(
        (id) =>
          spec.requirementIds.get(id) ??
          fail(
            t.field("Covers").where,
            `${t.title} · Link Covers to an existing requirement instead of spec.md#${id}`,
          ),
      );
      for (const key of after) {
        if (!keys.has(key)) {
          fail(
            t.field("After").where,
            `${t.title} · Link After to an existing task instead of #${key}`,
          );
        }
      }
      const worker = t.fields.has("Worker") ? t.value("Worker") : `standard ${defaultReasoning}`;
      const [capability, reasoning, ...extra] = worker.split(/\s+/u);
      if (extra.length > 0) {
        fail(t.where, "Specify worker capability and reasoning");
      }

      if (t.fields.has("Hold") && t.value("Hold") !== "Yes") {
        fail(t.where, "Use **Hold** Yes or omit it");
      }

      return {
        key: taskKey(t.key),
        title: t.title,
        description: `${t.body}\n\n**Verify** ${t.value("Verify")}`,
        acceptance: t.value("Done when"),
        requirements,
        blockedBy: after.map(taskKey),
        owns: t.values("Owns"),
        assignment: { capability, reasoning },
        ...(t.fields.has("Hold") ? { hold: true } : {}),
      };
    }),
  });
}
