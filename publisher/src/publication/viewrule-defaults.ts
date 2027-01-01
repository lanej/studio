import { Type } from "typebox";
import { Check } from "typebox/value";
import { posix } from "node:path";

export const viewruleConfigName = ".ui-review/config.json";

export function isViewruleConfig(path: string): boolean {
  return path === viewruleConfigName || path.endsWith("/" + viewruleConfigName);
}

const label = Type.String({ minLength: 1, maxLength: 80 });
const names = Type.Array(Type.String({ minLength: 1, maxLength: 160 }), {
  minItems: 1,
  maxItems: 128,
  uniqueItems: true,
});
const selection = Type.Union([
  names,
  Type.Object({
    include: names,
    exclude: Type.Optional(Type.Array(names.items, { maxItems: 128, uniqueItems: true })),
  }),
]);
const config = Type.Object({
  version: Type.Literal(1),
  sourcePaths: selection,
  accessibility: Type.Boolean(),
  pages: Type.Array(
    Type.Object({
      name: Type.String({ minLength: 1 }),
      path: Type.String({ minLength: 1 }),
      ready: Type.String({ minLength: 1 }),
      viewports: Type.Optional(selection),
    }),
    { minItems: 1, maxItems: 256 },
  ),
  viewports: Type.Array(
    Type.Object({
      name: label,
      width: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      height: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    }),
    { minItems: 1, maxItems: 32 },
  ),
});

type Viewports = { names: string[]; note?: string };

export function viewruleViewports(raw: string): Viewports | undefined {
  const value: unknown = JSON.parse(raw);
  if (!Check(config, value)) {
    return undefined;
  }

  const declared = value.viewports.map(({ name }) => name);
  if (
    new Set(declared).size !== declared.length ||
    new Set(value.pages.map(({ name }) => name)).size !== value.pages.length
  ) {
    return undefined;
  }

  const active = new Set<string>();
  let complex = false;
  for (const page of value.pages) {
    if (page.viewports === undefined) {
      for (const name of declared) {
        active.add(name);
      }
      continue;
    }

    const scope = Array.isArray(page.viewports)
      ? { include: page.viewports, exclude: [] }
      : page.viewports;
    const exclude = scope.exclude ?? [];
    // Exact names and a universal wildcard cover ordinary page restrictions. Do not
    // approximate the rest of Viewrule's glob language or silently discard declarations.
    const simple = (pattern: string) => pattern === "*" || !/[*?[\]{}()!+@\\]/u.test(pattern);
    if (![...scope.include, ...exclude].every(simple)) {
      complex = true;
      continue;
    }

    if (scope.include.some((pattern) => pattern !== "*" && !declared.includes(pattern))) {
      return undefined;
    }

    const matches = (pattern: string, name: string) =>
      pattern === name || (pattern === "*" && !name.startsWith(".") && !name.includes("/"));
    const selected = declared.filter(
      (name) =>
        scope.include.some((pattern) => matches(pattern, name)) &&
        !exclude.some((pattern) => matches(pattern, name)),
    );
    if (selected.length === 0) {
      return undefined;
    }

    for (const name of selected) {
      active.add(name);
    }
  }

  return complex
    ? {
        names: declared,
        note: "Complex page viewport selections were not expanded; inspect the declared matrix.",
      }
    : { names: declared.filter((name) => active.has(name)) };
}

export function viewruleProject(path: string): string {
  return posix.dirname(posix.dirname(path));
}
