import {
  Markdown,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type MarkdownTheme,
} from "@earendil-works/pi-tui";
import { selectorText } from "./text.ts";

export interface CalloutContent {
  readonly heading: string;
  readonly text: string;
  readonly symbol?: string | undefined;
}

export interface CalloutTheme {
  accent: (text: string) => string;
  bold: (text: string) => string;
  markdown: MarkdownTheme;
}

export function createCallout(
  content: CalloutContent,
  theme: CalloutTheme,
): Component {
  const heading = selectorText(content.heading).replace(/\s+/gu, " ").trim();
  const symbol = selectorText(content.symbol ?? "").trim();
  const body = new Markdown(selectorText(content.text), 0, 0, theme.markdown);

  return {
    invalidate() {
      body.invalidate();
    },
    render(width) {
      if (width <= 0) {
        return [];
      }

      const rule = width >= 4 ? `${theme.accent("▎")} ` : "";
      const inner = width - visibleWidth(rule);
      const withSymbol = symbol === "" ? heading : `${symbol} ${heading}`;
      const title = visibleWidth(withSymbol) <= inner ? withSymbol : heading;

      return [
        ...wrapTextWithAnsi(theme.accent(theme.bold(title)), inner),
        ...body.render(inner),
      ].map((line) => rule + line);
    },
  };
}
