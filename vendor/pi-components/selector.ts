import {
  Markdown,
  matchesKey,
  parseKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Component, MarkdownTheme } from "@earendil-works/pi-tui";
import { createCallout, type CalloutContent } from "./callout.ts";
import { selectorLinks, selectorText } from "./text.ts";

export interface SelectorItem {
  readonly label: string;
  readonly marker?: string | undefined;
  readonly description: string;
  readonly details?: string | undefined;
  readonly comparison?:
    | {
        readonly heading?: string | undefined;
        readonly note?: CalloutContent | undefined;
        readonly points: readonly {
          readonly mark: string;
          readonly text: string;
        }[];
      }
    | undefined;
  /** Caller-rendered terminal annotations, including OSC 8 links. */
  readonly annotations?: readonly string[] | undefined;
}

export interface SelectorTheme {
  accent: (text: string) => string;
  muted: (text: string) => string;
  bold: (text: string) => string;
  selected: (text: string) => string;
  markdown: MarkdownTheme;
}

export interface SelectorOptions {
  title: string;
  context?: string | undefined;
  annotations?: readonly string[] | undefined;
  items: readonly SelectorItem[];
  theme: SelectorTheme;
  /** Available rows, read again on each render so resizing works. */
  height: () => number;
  requestRender: () => void;
  /** Undefined means cancelled; selection always requires Enter. */
  onSelect: (index: number | undefined) => void;
}

export interface SelectorComponent extends Component {
  handleInput: (input: string) => void;
  keyHints: (width: number) => string;
}

interface SelectorContent {
  title: string;
  context?: string | undefined;
  annotations?: readonly string[] | undefined;
}

enum NavigationKey {
  Up = "up",
  Down = "down",
  Escape = "escape",
  Enter = "enter",
  Cancel = "ctrl+c",
  PageUp = "pageUp",
  PageDown = "pageDown",
  VimUp = "k",
  VimDown = "j",
}

enum View {
  Choices,
  Hints,
  Details,
}

enum SelectorKey {
  Hints = ";",
  Details = "l",
  Back = "h",
  Backspace = "backspace",
}

const hintKeys = Array.from("asdfghjkl");
const maxVisibleChoices = 12;

export function selectorHints(visibleChoices: number): string[] {
  if (visibleChoices <= hintKeys.length)
    return hintKeys.slice(0, visibleChoices);
  // Reserve the last key as a prefix when the viewport needs extra hints.
  return [...hintKeys.slice(0, -1), ...hintKeys.map((key) => `l${key}`)].slice(
    0,
    visibleChoices,
  );
}

function oneLine(value: string): string {
  return selectorText(value).replace(/\s+/gu, " ");
}

function markdownRows(
  value: string | undefined,
  width: number,
  theme: SelectorTheme,
): string[] {
  return value === undefined
    ? []
    : [
        ...new Markdown(selectorText(value), 0, 0, theme.markdown).render(
          width,
        ),
      ];
}

function joinBlocks(blocks: string[][]): string[] {
  return blocks
    .filter((block) => block.length > 0)
    .flatMap((block, index) => (index === 0 ? block : ["", ...block]));
}

function comparisonRows(
  comparison: SelectorItem["comparison"],
  width: number,
  theme: SelectorTheme,
): string[] {
  if (comparison === undefined) return [];
  const points = [
    ...(comparison.heading === undefined
      ? []
      : [theme.bold(comparison.heading)]),
    ...comparison.points.flatMap(({ mark, text }) => {
      const prefix = `${mark} `;
      const indent = visibleWidth(prefix);
      return markdownRows(text, Math.max(1, width - indent), theme).map(
        (line, index) => (index === 0 ? prefix : " ".repeat(indent)) + line,
      );
    }),
  ];
  const note = comparison.note;
  return note === undefined
    ? points
    : joinBlocks([points, [...createCallout(note, theme).render(width)]]);
}

function annotationBlock(items: readonly string[], width: number): string[] {
  return items.length === 0 ? [] : wrapTextWithAnsi(items.join("\n"), width);
}

function questionRows(
  prompt: SelectorContent,
  theme: SelectorTheme,
  width: number,
): string[] {
  const title = theme.accent(theme.bold(selectorLinks(oneLine(prompt.title))));
  const context =
    prompt.context === undefined
      ? ""
      : theme.muted(selectorLinks(oneLine(prompt.context)));
  return wrapTextWithAnsi(
    context === "" ? title : `${title} ${context}`,
    width,
  );
}

function details(
  prompt: SelectorContent,
  choice: SelectorItem,
  theme: SelectorTheme,
  width: number,
): string[] {
  const approach = [
    ...wrapTextWithAnsi(
      theme.bold(selectorLinks(oneLine(choice.label))),
      width,
    ),
    ...markdownRows(choice.description, width, theme),
    ...comparisonRows(choice.comparison, width, theme),
  ];
  return joinBlocks([
    questionRows(prompt, theme, width),
    approach,
    markdownRows(choice.details, width, theme),
    annotationBlock(
      [...(prompt.annotations ?? []), ...(choice.annotations ?? [])],
      width,
    ),
  ]);
}

const columnDivider = " │ ";
const splitWidth = 50;
const comparisonWidth = 82;

function preview(
  choice: SelectorItem,
  theme: SelectorTheme,
  width: number,
  comparison: SelectorItem["comparison"],
): string[] {
  return joinBlocks([
    markdownRows(choice.description, width, theme),
    comparisonRows(comparison, width, theme),
    markdownRows(choice.details, width, theme),
    annotationBlock(choice.annotations ?? [], width),
  ]);
}

function previewColumns(
  width: number,
  choiceWidth: number,
  choices: string[],
  details: string[],
  height: number,
  theme: SelectorTheme,
  comparison?: { width: number; lines: string[] },
): string[] {
  const detailWidth =
    width -
    choiceWidth -
    columnDivider.length -
    (comparison === undefined ? 0 : comparison.width + columnDivider.length);
  return Array.from({ length: height }, (_, index) => {
    const choice = choices[index] ?? panelRow(choiceWidth, "", theme);
    const detail = panelRow(detailWidth, details[index] ?? "", theme);
    const divider =
      details.length > 0 ? columnDivider : " ".repeat(columnDivider.length);
    const extra =
      comparison === undefined
        ? ""
        : `${theme.muted(columnDivider)}${panelRow(comparison.width, comparison.lines[index] ?? "", theme)}`;
    return `${choice}${theme.muted(divider)}${detail}${extra}`;
  });
}

function panelRow(
  width: number,
  text: string,
  theme: SelectorTheme,
  focused = false,
): string {
  const inner = Math.max(1, width - 2);
  const clipped = truncateToWidth(text, inner);
  const padding = " ".repeat(Math.max(0, width - 1 - visibleWidth(clipped)));
  const row = ` ${clipped}${padding}`;
  return focused ? theme.selected(row) : row;
}

export function createSelector(options: SelectorOptions): SelectorComponent {
  const { theme, items: choices, requestRender, onSelect } = options;
  const hasComparison = choices.some((item) => item.comparison !== undefined);
  const prompt = options;
  if (choices.length === 0)
    throw new RangeError("A selector needs at least one item");
  let finished = false;
  const complete = (index: number | undefined) => {
    if (finished) return;
    finished = true;
    onSelect(index);
  };
  let view = View.Choices;
  let focused = 0;
  let hintOptions: number[] = [];
  let visibleHints: string[] = [];
  const hintWidth = choices.length > 9 ? 2 : 1;
  let prefix = "";
  let scroll = 0;
  let maxScroll = 0;
  let pageStep = 1;
  let choicesScroll = 0;
  let revealFocus = false;
  let focusShown = false;
  const cancel = () => {
    complete(undefined);
  };
  return {
    invalidate() {},
    keyHints(width) {
      if (view === View.Details) return "j/k scroll · h back";
      if (view === View.Hints) return "Type a hint · Esc back";
      if (!focusShown) return "PgUp/PgDn · Enter show choice · Esc";
      const labels =
        maxScroll > 0
          ? [
              "PgUp/PgDn scroll · j/k move · ; hints · l details · Enter · Esc",
              "PgUp/PgDn · j/k · ; hints · l · Enter · Esc",
            ]
          : [
              "j/k move · ; hints · l details · Enter choose · Esc cancel",
              "j/k · ; hints · l details · Enter · Esc",
            ];
      return (
        labels.find((label) => visibleWidth(label) <= width) ??
        (maxScroll > 0 ? "PgUp/PgDn · j/k · ↵ · Esc" : "j/k · ; · l · ↵ · Esc")
      );
    },
    render(width) {
      const inner = Math.max(1, width - 2);
      const height = Math.max(1, options.height());
      pageStep = Math.max(1, height - 1);
      const panel = (line: string) => panelRow(width, line, theme);
      if (view === View.Details) {
        const choice = choices[focused];
        const body =
          choice === undefined ? [] : details(prompt, choice, theme, inner);
        maxScroll = Math.max(0, body.length - height);
        scroll = Math.min(scroll, maxScroll);
        return body.slice(scroll, scroll + height).map(panel);
      }

      const header = [...questionRows(prompt, theme, inner), ""].map(panel);
      const split = width >= splitWidth;
      const third = hasComparison && width >= comparisonWidth;
      const choiceWidth = split
        ? Math.min(42, Math.floor(width * (third ? 0.36 : 0.46)))
        : width;
      const compareWidth = third
        ? Math.floor((width - choiceWidth - 2 * columnDivider.length) * 0.55)
        : 0;
      const previewWidth = split
        ? width -
          choiceWidth -
          columnDivider.length -
          2 -
          (third ? compareWidth + columnDivider.length : 0)
        : inner;
      const optionRows = third
        ? [panelRow(choiceWidth, theme.bold("Options"), theme)]
        : [];
      const starts: number[] = [];
      for (const [index, choice] of choices.entries()) {
        starts.push(header.length + optionRows.length);
        const active = index === focused;
        const hint = visibleHints[hintOptions.indexOf(index)];
        const indicator =
          view !== View.Hints
            ? ""
            : hint?.startsWith(prefix) === true
              ? `${theme.accent(theme.bold(hint.padEnd(hintWidth)))} `
              : " ".repeat(hintWidth + 1);
        const badge = choice.marker === undefined ? "" : choice.marker + " ";
        const marker = (active ? "→ " : "  ") + indicator + badge;
        const label = selectorLinks(oneLine(choice.label));
        const rows = wrapTextWithAnsi(
          label,
          Math.max(1, choiceWidth - 5 - hintWidth - visibleWidth(badge)),
        );
        const expandable =
          choice.comparison !== undefined ||
          choice.details !== undefined ||
          (choice.annotations?.length ?? 0) > 0;
        for (const [row, line] of rows.entries()) {
          const suffix =
            expandable &&
            row === rows.length - 1 &&
            visibleWidth(marker + line) + 2 <= choiceWidth - 2
              ? ` ${theme.accent("▸")}`
              : "";
          optionRows.push(
            panelRow(
              choiceWidth,
              (row === 0
                ? marker
                : theme.muted(row === rows.length - 1 ? "╰ " : "╎ ") +
                  " ".repeat(visibleWidth(indicator + badge))) +
                line +
                suffix,
              theme,
              active,
            ),
          );
        }
      }
      const choice = choices[focused];
      const lines =
        choice === undefined
          ? []
          : preview(
              choice,
              theme,
              previewWidth,
              third ? undefined : choice.comparison,
            );
      const answerRows = third ? [theme.bold("Answer"), ...lines] : lines;
      const comparison = third
        ? {
            width: compareWidth,
            lines: comparisonRows(choice?.comparison, compareWidth - 2, theme),
          }
        : undefined;
      const body = split
        ? previewColumns(
            width,
            choiceWidth,
            optionRows,
            answerRows,
            Math.max(
              optionRows.length,
              answerRows.length,
              comparison?.lines.length ?? 0,
            ),
            theme,
            comparison,
          )
        : [
            ...optionRows,
            ...(lines.length === 0 ? [] : ["", ...lines].map(panel)),
          ];
      const rows = [...header, ...body];
      maxScroll = Math.max(0, rows.length - height);
      if (revealFocus) {
        const start = starts[focused] ?? 0;
        const end = starts[focused + 1] ?? header.length + optionRows.length;
        scroll = Math.min(
          start,
          Math.max(scroll, Math.min(end - height, start)),
        );
        revealFocus = false;
      }
      scroll = Math.min(scroll, maxScroll);
      const selectedStart = starts[focused];
      focusShown =
        selectedStart !== undefined &&
        selectedStart >= scroll &&
        selectedStart < scroll + height;
      if (view === View.Choices) {
        hintOptions = starts
          .flatMap((start, index) =>
            start >= scroll && start < scroll + height ? [index] : [],
          )
          .slice(0, maxVisibleChoices);
        visibleHints = selectorHints(hintOptions.length);
      }
      return rows.slice(scroll, scroll + height);
    },
    handleInput(input) {
      if (finished) return;
      const escaped = matchesKey(input, NavigationKey.Escape);
      if (matchesKey(input, NavigationKey.Cancel)) {
        cancel();
        return;
      }

      const down =
        matchesKey(input, NavigationKey.VimDown) ||
        matchesKey(input, NavigationKey.Down);
      const up =
        matchesKey(input, NavigationKey.VimUp) ||
        matchesKey(input, NavigationKey.Up);
      if (view === View.Hints) {
        if (escaped) {
          view = View.Choices;
          prefix = "";
        } else if (matchesKey(input, SelectorKey.Backspace)) {
          prefix = prefix.slice(0, -1);
        } else {
          const key = parseKey(input);
          if (key !== undefined && /^[a-z]$/u.test(key)) {
            const candidate = prefix + key;
            const match = visibleHints.indexOf(candidate);
            if (match >= 0) {
              focused = hintOptions[match] ?? focused;
              revealFocus = true;
              focusShown = false;
              prefix = "";
              view = View.Choices;
            } else if (
              visibleHints.some((hint) => hint.startsWith(candidate))
            ) {
              prefix = candidate;
            }
          }
        }
      } else if (matchesKey(input, NavigationKey.PageDown)) {
        if (scroll < maxScroll) focusShown = false;
        scroll = Math.min(maxScroll, scroll + pageStep);
      } else if (matchesKey(input, NavigationKey.PageUp)) {
        if (scroll > 0) focusShown = false;
        scroll = Math.max(0, scroll - pageStep);
      } else if (view === View.Details) {
        if (escaped || matchesKey(input, SelectorKey.Back)) {
          view = View.Choices;
          scroll = choicesScroll;
          focusShown = false;
        } else if (down) scroll = Math.min(maxScroll, scroll + 1);
        else if (up) scroll = Math.max(0, scroll - 1);
      } else if (escaped) {
        cancel();
        return;
      } else if (matchesKey(input, NavigationKey.Enter)) {
        if (focusShown) {
          complete(focused);
          return;
        }
        revealFocus = true;
      } else if (
        matchesKey(input, SelectorKey.Hints) &&
        visibleHints.length > 0
      ) {
        view = View.Hints;
      } else if (matchesKey(input, SelectorKey.Details)) {
        choicesScroll = scroll;
        scroll = 0;
        view = View.Details;
      } else if (down) {
        focused = Math.min(choices.length - 1, focused + 1);
        focusShown = false;
        revealFocus = true;
      } else if (up) {
        focused = Math.max(0, focused - 1);
        focusShown = false;
        revealFocus = true;
      }
      requestRender();
    },
  };
}
