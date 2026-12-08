import type { Theme } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, foregroundAnsi, indexedColor, parseColor, rgbColor } from "@earendil-works/pi-tui";
import { usesThemeBase } from "../components/theme-identity.ts";
import nord from "../resources/colors.json" with { type: "json" };
import sage from "../resources/sage-terminal-ui.json" with { type: "json" };

const palettes = [
  { base: "sage-midnight", slots: sage.ansi.map(parseColor) },
  { base: "dotfiles", slots: nord.ansi.map(parseColor) },
];

export function shellColorAnsi(
  theme: Pick<Theme, "name" | "getColorMode">,
  color: number | readonly [number, number, number],
  background: boolean,
): string {
  const paint = background ? backgroundAnsi : foregroundAnsi;
  const mode = theme.getColorMode();
  if (typeof color !== "number") return paint(rgbColor(...color), mode);
  const slot = color < 16 ? palettes.find(({ base }) => usesThemeBase(theme.name, base))?.slots[color] : undefined;
  return paint(slot ?? indexedColor(color), mode);
}
