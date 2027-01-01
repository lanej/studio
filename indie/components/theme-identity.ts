import { readFileSync } from "node:fs";
import { z } from "zod";

export function configuredThemeName(base: string, fingerprint: string): string {
  return `studio-toml-${encodeURIComponent(base)}-${fingerprint}`;
}

export function usesThemeBase(name: string | undefined, base: string): boolean {
  if (name === base) {
    return true;
  }

  const prefix = configuredThemeName(base, "");
  return name?.startsWith(prefix) === true && /^[a-f0-9]{64}$/u.test(name.slice(prefix.length));
}

const themeVariables = new Map<string, Readonly<Record<string, string>>>();

export function rememberThemeVariables(name: string, values: Readonly<Record<string, unknown>>) {
  const vars = Object.fromEntries(
    Object.entries(values).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && rgb.test(entry[1]),
    ),
  );
  themeVariables.set(name, vars);
  return vars;
}

const generatedThemeVariables = z.object({
  vars: z.record(z.string(), z.unknown()).optional(),
});
const rgb = /^#[0-9a-f]{6}$/iu;

export function configuredThemeVariables(theme: {
  name?: string | undefined;
  sourcePath?: string | undefined;
}) {
  const { name, sourcePath } = theme;
  if (name === undefined) {
    return undefined;
  }

  const remembered = themeVariables.get(name);
  if (remembered !== undefined) {
    return remembered;
  }

  if (sourcePath === undefined || !/^studio-toml-.+-[a-f0-9]{64}$/u.test(name)) {
    return undefined;
  }

  try {
    const definition = generatedThemeVariables.parse(JSON.parse(readFileSync(sourcePath, "utf8")));
    return rememberThemeVariables(name, definition.vars ?? {});
  } catch {
    return undefined;
  }
}
