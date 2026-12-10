import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { usesThemeBase } from "../components/theme-identity.ts";
import sage from "../resources/sage-midnight.json" with { type: "json" };
import sageTerminal from "../resources/sage-terminal-ui.json" with { type: "json" };

export interface CaptureTheme {
  name: string;
  foreground: string;
  background: string;
  ansiPalette: readonly string[];
}

const sageCaptureTheme: CaptureTheme = {
  name: sage.name,
  foreground: sage.colors.text,
  background: sage.export.pageBg,
  ansiPalette: sageTerminal.ansi,
};

const settings = z.object({ theme: z.string().optional() });
const themeDocument = z.object({
  name: z.string(),
  colors: z.object({ text: z.string() }),
  export: z.object({ pageBg: z.string() }),
  vars: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
});
const hex = z.string().regex(/^#[a-f\d]{6}$/iu);
const missingFile = z.object({ code: z.literal("ENOENT") });

function selectedTheme(path: string): string | undefined {
  try {
    return settings.parse(JSON.parse(readFileSync(path, "utf8"))).theme;
  } catch (error) {
    if (!missingFile.safeParse(error).success) throw error;
    return undefined;
  }
}

export function piCaptureTheme(project: string, agent: string, override?: string): CaptureTheme {
  const name =
    override ?? selectedTheme(join(project, ".pi", "settings.json")) ?? selectedTheme(join(agent, "settings.json"));
  if (name === undefined || !/^[\w-]+$/u.test(name))
    throw new Error(`Select a file-backed theme for the native capture in ${project}`);
  if (!usesThemeBase(name, sage.name)) throw new Error(`No terminal capture palette is defined for Pi theme ${name}`);

  const path = join(agent, "themes", `${name}.json`);
  let document: z.infer<typeof themeDocument>;
  try {
    document = themeDocument.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if (name === sage.name && missingFile.safeParse(error).success) return sageCaptureTheme;
    throw error;
  }
  if (document.name !== name) throw new Error(`Expected Pi theme ${name} in ${path}, found ${document.name}`);
  const resolve = (value: string) => hex.parse(document.vars[value] ?? value);
  return {
    name,
    foreground: resolve(document.colors.text),
    background: resolve(document.export.pageBg),
    ansiPalette: sageTerminal.ansi,
  };
}
