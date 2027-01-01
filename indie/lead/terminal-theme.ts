import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  getAgentDir,
  getPackageDir,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { configuredThemeName, rememberThemeVariables } from "../components/theme-identity.ts";
import type { StudioConfig } from "../config.ts";
import bundled from "../resources/sage-midnight.json" with { type: "json" };

const themeDocument = z.looseObject({
  colors: z.record(z.string(), z.union([z.string(), z.number()])),
  vars: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  export: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});
const piThemeSchema = z.object({
  properties: z.object({ colors: z.object({ properties: z.record(z.string(), z.unknown()) }) }),
});

export async function loadTerminalTheme(
  settings: NonNullable<StudioConfig["display"]["theme"]>,
  ui: ExtensionContext["ui"],
): Promise<Theme> {
  const { base, appearance, colors, export: exportColors } = settings;
  const source =
    base === bundled.name ? undefined : ui.getAllThemes().find(({ name }) => name === base)?.path;
  if (base !== bundled.name && (source === undefined || ui.getTheme(base) === undefined)) {
    throw new Error(`display.theme.base must name a valid file-backed Pi theme: ${base}`);
  }

  const palette = themeDocument.parse(
    source === undefined ? bundled : JSON.parse(await readFile(source, "utf8")),
  );
  const schema = piThemeSchema.parse(
    JSON.parse(await readFile(join(getPackageDir(), "schemas", "theme.schema.json"), "utf8")),
  );
  for (const role of Object.keys(colors)) {
    if (!Object.hasOwn(schema.properties.colors.properties, role)) {
      throw new Error(`Unknown Pi theme color: display.theme.colors.${role}`);
    }
  }
  const definition = {
    ...palette,
    ...(appearance === undefined ? {} : { appearance }),
    colors: { ...palette.colors, ...colors },
    vars: {
      ...palette.vars,
      ...settings.vars,
      ...(colors["border"] === undefined ? {} : { studioBorder: colors["border"] }),
      ...(colors["borderMuted"] === undefined ? {} : { studioBorderMuted: colors["borderMuted"] }),
    },
    export: { ...palette.export, ...exportColors },
  };
  const digest = createHash("sha256").update(JSON.stringify(definition)).digest("hex");
  const name = configuredThemeName(base, digest);
  const contents = `${JSON.stringify({ ...definition, name })}\n`;
  const directory = join(getAgentDir(), "themes");
  const path = join(directory, `${name}.json`);
  const stage = join(directory, `.${randomUUID()}.stage`);
  await mkdir(directory, { recursive: true });
  await writeFile(stage, contents, { mode: 0o600, flag: "wx" });
  try {
    await link(stage, path);
  } catch (error) {
    if (!z.object({ code: z.literal("EEXIST") }).safeParse(error).success) {
      throw error;
    }

    if ((await readFile(path, "utf8")) !== contents) {
      throw new Error(`Studio theme cache entry was modified: ${path}`);
    }
  } finally {
    await rm(stage, { force: true });
  }
  const theme = ui.getTheme(name);
  if (theme === undefined) {
    throw new Error("Pi could not load the generated display.theme definition");
  }

  rememberThemeVariables(name, definition.vars);
  return theme;
}
