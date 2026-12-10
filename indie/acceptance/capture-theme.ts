import sage from "../resources/sage-terminal-ui.json" with { type: "json" };

export interface CaptureTheme {
  name: string;
  source: "terminal-emulator" | "fixture-profile";
  foreground: string;
  background: string;
  ansiPalette: readonly string[];
}

export const sageCaptureTheme: CaptureTheme = {
  name: "sage-midnight",
  source: "fixture-profile",
  foreground: sage.roles.text,
  background: sage.roles.surface,
  ansiPalette: sage.ansi,
};
