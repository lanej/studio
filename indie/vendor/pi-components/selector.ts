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
  Left = "left",
  Right = "right",
  Escape = "escape",
  Enter = "enter",
  Cancel = "ctrl+c",
  PageUp = "ctrl+u",
  PageDown = "ctrl+d",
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
  if (visibleChoices <= hintKeys.length) {
    return hintKeys.slice(0, visibleChoices);
  }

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
  if (comparison === undefined) {
    return [];
  }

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

function preview(
  choice: SelectorItem,
  theme: SelectorTheme,
  width: number,
): string[] {
  return joinBlocks([
    markdownRows(choice.description, width, theme),
    comparisonRows(choice.comparison, width, theme),
    markdownRows(choice.details, width, theme),
    annotationBlock(choice.annotations ?? [], width),
  ]);
}

function flowOptions(
  choices: readonly string[][],
  width: number,
  separator: string,
): { rows: string[]; starts: number[] } {
  const rows: string[] = [];
  const starts: number[] = [];
  let line = "";
  const separatorWidth = visibleWidth(separator);
  for (const choice of choices) {
    const first = choice[0] ?? "";
    if (
      choice.length > 1 ||
      visibleWidth(line) + separatorWidth + visibleWidth(first) > width
    ) {
      if (line !== "") {
        rows.push(line);
      }

      line = "";
    }

    starts.push(rows.length);
    if (choice.length > 1) {
      rows.push(...choice);
    } else {
      line = line === "" ? first : line + separator + first;
    }
  }
  if (line !== "") {
    rows.push(line);
  }

  return { rows, starts };
}

function panelRow(width: number, text: string): string {
  const clipped = truncateToWidth(text, Math.max(1, width - 2));
  return ` ${clipped}${" ".repeat(Math.max(0, width - 1 - visibleWidth(clipped)))}`;
}

export function createSelector(options: SelectorOptions): SelectorComponent {
  const { theme, items: choices, requestRender, onSelect } = options;
  const prompt = options;
  if (choices.length === 0) {
    throw new RangeError("A selector needs at least one item");
  }

  let finished = false;
  const complete = (index: number | undefined) => {
    if (finished) {
      return;
    }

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
      if (view === View.Details) {
        return width >= 40
          ? "j/k or Ctrl+U/Ctrl+D scroll · h back"
          : "j/k scroll · h back";
      }

      if (view === View.Hints) {
        return "Type a hint · Esc back";
      }

      if (!focusShown) {
        return "Ctrl+U/Ctrl+D · Enter show choice · Esc";
      }

      const labels =
        maxScroll > 0
          ? [
              "Ctrl+U/Ctrl+D scroll · j/k move · ; hints · l details · Enter · Esc",
              "Ctrl+U/Ctrl+D · j/k · ; hints · l · Enter · Esc",
            ]
          : [
              "j/k move · ; hints · l details · Enter choose · Esc cancel",
              "j/k · ; hints · l details · Enter · Esc",
            ];

      return (
        labels.find((label) => visibleWidth(label) <= width) ??
        (maxScroll > 0
          ? "Ctrl+U/Ctrl+D · j/k · ↵ · Esc"
          : "j/k · ; · l · ↵ · Esc")
      );
    },
    render(width) {
      const inner = Math.max(1, width - 2);
      const height = Math.max(1, options.height());
      pageStep = Math.max(1, height - 1);
      const panel = (line: string) => panelRow(width, line);
      if (view === View.Details) {
        const choice = choices[focused];
        const body =
          choice === undefined ? [] : details(prompt, choice, theme, inner);
        maxScroll = Math.max(0, body.length - height);
        scroll = Math.min(scroll, maxScroll);
        return body.slice(scroll, scroll + height).map(panel);
      }

      const header = questionRows(prompt, theme, inner);
      const renderChoices = (hints?: ReadonlyMap<number, string>) =>
        choices.map((choice, index) => {
          const active = index === focused;
          const hint = hints?.get(index);
          const indicator =
            hints === undefined
              ? (active ? "→" : " ").padEnd(hintWidth)
              : hint?.startsWith(prefix) === true
                ? theme.accent(theme.bold(hint.padEnd(hintWidth)))
                : " ".repeat(hintWidth);
          const badge = choice.marker === undefined ? "" : `${choice.marker} `;
          const marker = `${indicator} ${badge}`;
          const label = selectorLinks(oneLine(choice.label));
          const expandable =
            choice.comparison !== undefined ||
            choice.details !== undefined ||
            (choice.annotations?.length ?? 0) > 0;
          const available = Math.max(1, inner - visibleWidth(marker));
          const rows = wrapTextWithAnsi(label, available);

          return rows.map((line, row) => {
            const suffix =
              expandable &&
              row === rows.length - 1 &&
              visibleWidth(line) + 2 <= available
                ? ` ${theme.accent("▸")}`
                : "";
            const leading =
              row === 0
                ? marker
                : theme.muted(row === rows.length - 1 ? "╰ " : "╎ ") +
                  " ".repeat(hintWidth - 1 + visibleWidth(badge));
            const text = leading + line + suffix;
            return active ? theme.selected(text) : text;
          });
        });
      const choiceRows = renderChoices();
      const separator = theme.muted(" │ ");
      const optionsLayout = flowOptions(choiceRows, inner, separator);
      const starts = optionsLayout.starts.map((start) => header.length + start);
      const choice = choices[focused];
      const selectedStart = starts[focused];
      const lines = choice === undefined ? [] : preview(choice, theme, inner);
      const previewRows =
        lines.length === 0 ? [] : [theme.muted("─".repeat(inner)), ...lines];
      const previewStart = header.length + optionsLayout.rows.length;
      const unpinnedMaxScroll = Math.max(
        0,
        previewStart + previewRows.length - height,
      );
      const maxPinRows = Math.max(0, height - 2);
      const labelRows =
        choice === undefined ||
        selectedStart === undefined ||
        maxPinRows === 0 ||
        unpinnedMaxScroll <= selectedStart
          ? []
          : wrapTextWithAnsi(
              theme.accent(
                theme.bold(
                  `Selected · ${selectorLinks(oneLine(choice.label))}`,
                ),
              ),
              inner,
            );
      const pin =
        labelRows.length <= maxPinRows
          ? labelRows
          : wrapTextWithAnsi(
              theme.accent(theme.bold(`Option ${String(focused + 1)}`)),
              inner,
            ).slice(0, maxPinRows);
      maxScroll = unpinnedMaxScroll + pin.length;
      if (revealFocus) {
        const start = starts[focused] ?? 0;
        const end = start + (choiceRows[focused]?.length ?? 1);
        scroll = Math.min(
          start,
          Math.max(scroll, Math.min(end - height, start)),
        );
        revealFocus = false;
      }

      scroll = Math.min(scroll, maxScroll);
      const context =
        selectedStart !== undefined && scroll > selectedStart ? pin : [];
      const bodyHeight = height - context.length;
      pageStep = Math.max(1, bodyHeight - 1);
      focusShown =
        selectedStart !== undefined &&
        selectedStart >= scroll &&
        selectedStart < scroll + bodyHeight;
      const nextHintOptions = starts
        .flatMap((start, index) =>
          start >= scroll && start < scroll + bodyHeight ? [index] : [],
        )
        .slice(0, maxVisibleChoices);
      if (
        hintOptions.length !== nextHintOptions.length ||
        hintOptions.some(
          (index, position) => index !== nextHintOptions[position],
        )
      ) {
        prefix = "";
      }

      hintOptions = nextHintOptions;
      visibleHints = selectorHints(hintOptions.length);
      const displayedOptions =
        view === View.Hints
          ? flowOptions(
              renderChoices(
                new Map(
                  hintOptions.map((index, position) => [
                    index,
                    visibleHints[position] ?? "",
                  ]),
                ),
              ),
              inner,
              separator,
            ).rows
          : optionsLayout.rows;
      const rows = [...header, ...displayedOptions, ...previewRows];

      return [...context, ...rows.slice(scroll, scroll + bodyHeight)].map(
        panel,
      );
    },
    handleInput(input) {
      if (finished) {
        return;
      }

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
        if (scroll < maxScroll) {
          focusShown = false;
        }

        scroll = Math.min(maxScroll, scroll + pageStep);
      } else if (matchesKey(input, NavigationKey.PageUp)) {
        if (scroll > 0) {
          focusShown = false;
        }

        scroll = Math.max(0, scroll - pageStep);
      } else if (view === View.Details) {
        if (escaped || matchesKey(input, SelectorKey.Back)) {
          view = View.Choices;
          scroll = choicesScroll;
          focusShown = false;
        } else if (down) {
          scroll = Math.min(maxScroll, scroll + 1);
        } else if (up) {
          scroll = Math.max(0, scroll - 1);
        }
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
      } else if (down || matchesKey(input, NavigationKey.Right)) {
        focused = Math.min(choices.length - 1, focused + 1);
        focusShown = false;
        revealFocus = true;
      } else if (up || matchesKey(input, NavigationKey.Left)) {
        focused = Math.max(0, focused - 1);
        focusShown = false;
        revealFocus = true;
      }

      requestRender();
    },
  };
}
