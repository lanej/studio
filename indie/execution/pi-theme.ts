import { getMarkdownTheme, initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import type { EditorTheme } from "@earendil-works/pi-tui";
import { join } from "node:path";
import { packageRoot } from "../package-resources.ts";

interface PiThemeApi {
  theme: Theme;
  getEditorTheme(): EditorTheme;
  getTerminalTheme(): "light" | "dark";
  resolveThemeSetting(setting: string | undefined, terminal: "light" | "dark"): string | undefined;
  loadThemeFromPath(path: string): Theme;
  getThemeByName(name: string): Theme | undefined;
  setThemeInstance(theme: Theme): void;
}

function isPiThemeApi(value: unknown): value is PiThemeApi {
  return (
    typeof value === "object" &&
    value !== null &&
    "theme" in value &&
    [
      "getEditorTheme",
      "getTerminalTheme",
      "resolveThemeSetting",
      "loadThemeFromPath",
      "getThemeByName",
      "setThemeInstance",
    ].every((name) => typeof Reflect.get(value, name) === "function")
  );
}

// Pi exposes chat widgets publicly and keeps their theme loader in the pinned package.
const themeModule = new URL(
  "./modes/interactive/theme/theme.js",
  import.meta.resolve("@earendil-works/pi-coding-agent"),
);
const themeExports: unknown = await import(themeModule.href);
if (!isPiThemeApi(themeExports)) {
  throw new Error("The installed Pi package does not provide its chat theme loader");
}

export const piTheme = themeExports;

export function bundledSageMarkdownTheme() {
  piTheme.setThemeInstance(
    piTheme.loadThemeFromPath(join(packageRoot, "resources/sage-midnight.json")),
  );
  return getMarkdownTheme();
}

export function configuredMarkdownTheme(name: string | undefined) {
  if (name === "sage-midnight" && piTheme.getThemeByName(name) === undefined) {
    return bundledSageMarkdownTheme();
  }

  initTheme(name);
  return getMarkdownTheme();
}
