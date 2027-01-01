import { getMarkdownTheme, type Theme, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
  Container,
  Markdown,
  Spacer,
  Text,
  sliceByColumn,
  truncateToWidth,
  visibleWidth,
  type Component,
} from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { z } from "zod";
import { inlineReplacement, type DiffDisplay } from "../../code-intelligence/diff.ts";
import type { MemoryChange } from "./personal-memory-hermes.ts";

const targetNames = { user: "User", memory: "Memory", failure: "Failure" };

interface ReviewLine {
  target: MemoryChange["target"];
  sign: "-" | "+";
  text: string;
  pair: number | undefined;
}

// A review can rewrite the same note several times. Cancel intermediate text
// within its own target so the notice shows just what the review changed.
export function reviewLines(changes: MemoryChange[]): ReviewLine[] {
  const lines = new Map<string, ReviewLine>();

  function record(
    target: ReviewLine["target"],
    sign: ReviewLine["sign"],
    text: string,
    pair: number | undefined,
  ) {
    const key = `${target}:${text}`;
    const previous = lines.get(key);
    if (previous !== undefined && previous.sign !== sign) {
      lines.delete(key);
      return;
    }

    lines.set(key, { target, sign, text: selectorText(text), pair });
  }

  for (const [index, { target, removed, added }] of changes.entries()) {
    // Adjacent remove and add operations can describe unrelated notes.
    const pair = removed.length === 1 && added.length === 1 ? index : undefined;
    for (const text of removed) {
      record(target, "-", text, pair);
    }
    for (const text of added) {
      record(target, "+", text, pair);
    }
  }
  return [...lines.values()];
}

const previewWidth = 80;

// Preserve whitespace and whole words (including hyphens) on either side of one substitution.
function compactNote(
  before: string,
  after: string,
  theme: Theme,
  display: DiffDisplay | undefined,
) {
  if (before.includes("\n") || after.includes("\n")) {
    return undefined;
  }

  const old = before.split(/(\s+)/u);
  const next = after.split(/(\s+)/u);
  if (old.length !== next.length) {
    return undefined;
  }

  const index = old.findIndex((part, i) => part !== next[i]);
  const original = old[index];
  const updated = next[index];
  if (original === undefined || updated === undefined || index % 2 !== 0) {
    return undefined;
  }

  if (original === "" || updated === "") {
    return undefined;
  }

  const suffix = next.slice(index + 1).join("");
  if (suffix !== old.slice(index + 1).join("")) {
    return undefined;
  }

  const change = inlineReplacement(theme, original, updated, display);
  const room = previewWidth - visibleWidth(change);
  if (room < 2) {
    return undefined;
  }

  const prefix = next.slice(0, index).join("");
  const width = visibleWidth(prefix);
  // Keep the actual edit in view even at the end of a long note.
  const start =
    width >= room ? "…" + sliceByColumn(prefix, width - room + 2, room - 2, true) : prefix;
  return truncateToWidth(start + change + suffix, previewWidth);
}

export function reviewNotice(
  lines: ReviewLine[],
  theme: Theme | undefined,
  expanded = false,
  display?: DiffDisplay,
): string {
  if (lines.length === 0) {
    return "No automatic memory changes in this session.";
  }

  const title = "💾 Memory updated";
  // RPC consumers only receive note contents on an explicit request.
  if (!theme && !expanded) {
    return title;
  }

  const heading = theme?.bold(theme.fg("accent", title)) ?? title;
  const edits: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line) {
      continue;
    }

    const { target, sign, text, pair } = line;
    const next = lines[index + 1];
    if (theme && !expanded && pair !== undefined && next?.pair === pair) {
      const compact = compactNote(text, next.text, theme, display);
      if (compact !== undefined) {
        edits.push(
          `  ${theme.fg("warning", theme.bold("~"))}  ${theme.fg("toolDiffContext", targetNames[target].padEnd(7))}  ${compact}`,
        );
        index++;
        continue;
      }
    }

    const prefix = `  ${sign}  ${targetNames[target].padEnd(7)}  `;
    const content = expanded
      ? text.replaceAll("\n", `\n${" ".repeat(prefix.length)}`)
      : truncateToWidth(text.replace(/\s+/gu, " "), previewWidth);
    const row = prefix + content;
    edits.push(theme?.fg(sign === "+" ? "toolDiffAdded" : "toolDiffRemoved", row) ?? row);
  }
  if (!expanded && edits.length > 4) {
    edits.splice(4, edits.length, `  … ${String(edits.length - 4)} more`);
  }

  return [heading, ...edits].join("\n");
}

const displayText = z.string().transform(selectorText);
const memoryArgs = z.object({
  query: displayText.optional(),
  target: displayText.optional(),
  category: displayText.optional(),
  project: displayText.optional(),
  limit: z.number().optional(),
  content: displayText.optional(),
  old_text: displayText.optional(),
  failure_reason: displayText.optional(),
});
const searchHit = z.object({
  content: displayText,
  target: displayText,
  project: displayText.nullable(),
  category: displayText.nullable(),
  created: displayText,
  lastReferenced: displayText,
});
const memoryReceipt = z.object({
  success: z.boolean(),
  error: displayText.optional(),
  message: displayText.optional(),
  warning: displayText.optional(),
  warnings: z.array(displayText).optional(),
  entry_count: z.int().optional(),
  usage: displayText.optional(),
  entries: z.array(displayText).optional(),
  evicted_entries: z.array(displayText).optional(),
  matches: z.array(displayText).optional(),
  hits: z.array(searchHit).optional(),
  output: displayText.optional(),
});

type Receipt = z.infer<typeof memoryReceipt>;

type RenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

function readReceipt(details: unknown, text: string): Receipt | undefined {
  const parsed = memoryReceipt.safeParse(details);
  if (parsed.success) {
    return parsed.data;
  }

  // Older saved results can carry the write receipt only in their text block.
  if (!text.trimStart().startsWith("{")) {
    return undefined;
  }

  try {
    return memoryReceipt.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

function note(source: string): Markdown {
  return new Markdown(source, 0, 0, getMarkdownTheme());
}

function preview(body: Component, context: RenderContext, rows: number, more = false): Component {
  if (context.expanded) {
    return body;
  }

  return {
    invalidate() {
      body.invalidate();
    },
    render(width) {
      const lines = body.render(width);
      if (lines.length <= rows && !more) {
        return lines;
      }

      const visible = lines.slice(0, rows);
      // At a paragraph break, keep the next block (including its code-fence label) together.
      const lastBreak = visible.findLastIndex((line) => selectorText(line).trim() === "");
      if (lines.length > rows && lastBreak > 0) {
        visible.length = lastBreak;
      }

      return [...visible, truncateToWidth(context.keyHint("app.tools.expand", "to expand"), width)];
    },
  };
}

function entryList(
  body: Container,
  title: string,
  entries: readonly string[] | undefined,
  theme: Theme,
) {
  if (!entries || entries.length === 0) {
    return;
  }

  body.addChild(new Text(theme.fg("muted", title), 0, 0));
  for (const entry of entries) {
    body.addChild(note(entry));
  }
}

function writeReceipt(data: Receipt, failed: boolean, expanded: boolean, theme: Theme): Container {
  const body = new Container();
  const warnings = new Set([
    ...(data.warnings ?? []),
    ...(data.warning === undefined ? [] : [data.warning]),
  ]);
  // Hermes also appends each warning to message. Give it its own visible row once.
  let message =
    data.error ?? data.message ?? (failed ? "Memory operation failed." : "Memory updated.");
  for (const warning of [...warnings].reverse()) {
    const suffix = ` Warning: ${warning}`;
    if (message.endsWith(suffix)) {
      message = message.slice(0, -suffix.length);
    }
  }
  const status = theme.fg(failed ? "error" : "success", message);
  const count = data.entry_count;
  const detail = [
    count === undefined ? undefined : `${String(count)} ${count === 1 ? "entry" : "entries"}`,
    data.usage,
  ]
    .filter(Boolean)
    .join(" · ");
  body.addChild(
    new Text(status + (detail !== "" ? theme.fg("muted", `  ·  ${detail}`) : ""), 0, 0),
  );
  for (const warning of warnings) {
    body.addChild(new Text(theme.fg("warning", warning), 0, 0));
  }
  entryList(body, "Matching entries", data.matches, theme);
  entryList(body, "Rotated out", data.evicted_entries, theme);
  if ((data.evicted_entries?.length ?? 0) > 0) {
    body.addChild(
      new Text(theme.fg("muted", "Add a rotated entry again to keep it active."), 0, 0),
    );
  }

  if (expanded) {
    entryList(body, "Current entries", data.entries, theme);
  }

  return body;
}

function searchResults(data: Receipt, theme: Theme): Component {
  if (!data.hits || data.hits.length === 0) {
    // Saved searches from earlier Hermes versions retain the formatted listing.
    return note(data.message ?? data.output ?? "No memories found.");
  }

  const body = new Container();
  const count = data.hits.length;
  body.addChild(
    new Text(theme.fg("muted", `${String(count)} ${count === 1 ? "match" : "matches"}`), 0, 0),
  );
  for (const [index, hit] of data.hits.entries()) {
    if (index > 0) {
      body.addChild(new Spacer(1));
    }

    body.addChild(note(hit.content));
    const context = [
      hit.target,
      hit.category,
      hit.project,
      `Created ${hit.created}`,
      `Last used ${hit.lastReferenced}`,
    ];
    body.addChild(new Text(theme.fg("muted", context.filter(Boolean).join(" · ")), 0, 0));
  }
  return body;
}

const toolTitles = new Map([
  ["memory_add", "Add note"],
  ["memory_replace", "Replace note"],
  ["memory_remove", "Remove note"],
  ["memory_search", "Search memory"],
]);

export function memoryRenderers(name: string, label: string): ToolRenderers {
  const search = name === "memory_search";

  return {
    renderCall(args, theme, context) {
      const input = memoryArgs.safeParse(args).data;
      const body = new Container();
      const title = theme.fg("toolTitle", theme.bold(toolTitles.get(name) ?? label));
      const metadata = [
        input?.target === undefined ? undefined : `target ${input.target}`,
        input?.category,
        input?.project === undefined ? undefined : `project ${input.project}`,
        input?.limit === undefined ? undefined : `limit ${String(input.limit)}`,
      ];
      const heading = [
        title,
        input?.query,
        theme.fg("muted", metadata.filter(Boolean).join(" · ")),
      ];
      body.addChild(new Text(heading.filter(Boolean).join("  "), 0, 0));
      if (input?.old_text !== undefined) {
        body.addChild(new Text(theme.fg("muted", "Matching  ") + input.old_text, 0, 0));
      }

      if (input?.content !== undefined) {
        body.addChild(note(input.content));
      }

      if (input?.failure_reason !== undefined) {
        body.addChild(new Text(theme.fg("muted", "Reason  ") + input.failure_reason, 0, 0));
      }

      return preview(body, context, 3);
    },
    renderResult(result, options, theme, context) {
      const text = result.content
        .flatMap((item) => (item.type === "text" ? [item.text] : []))
        .join("\n");
      const data = readReceipt(result.details, text);
      const failed = context.isError || data?.success === false;
      let body: Component;
      if (!data) {
        const source = selectorText(text);
        body = failed ? new Text(theme.fg("error", source), 0, 0) : note(source);
      } else if (search && !failed) {
        body = searchResults(data, theme);
      } else {
        body = writeReceipt(data, failed, options.expanded, theme);
      }

      return preview(body, context, 4, Boolean(data?.entries?.length));
    },
  };
}
