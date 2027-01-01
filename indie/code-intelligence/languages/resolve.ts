import { languageDefinitions, type LanguageDefinition } from "./registry.ts";

type Match = LanguageDefinition | "ambiguous";

type Evidence = "explicit" | "embedded-verified" | "filename" | "shebang";

export interface LanguageEvidence {
  readonly explicit?: string;
  readonly verifiedEmbedded?: string;
  readonly path?: string;
  readonly firstLine?: string;
}

export type LanguageResolution =
  | {
      readonly state: "resolved";
      readonly language: LanguageDefinition;
      readonly evidence: Evidence;
    }
  | { readonly state: "unknown" }
  | { readonly state: "ambiguous"; readonly evidence: Evidence };

const byId = new Map(languageDefinitions.map((language) => [language.id, language]));

export function languageDefinition(id: string): LanguageDefinition | undefined {
  return byId.get(id);
}

function add(index: Map<string, Match>, key: string, language: LanguageDefinition): void {
  const prior = index.get(key);
  index.set(key, prior === undefined || prior === language ? language : "ambiguous");
}

export function createLanguageResolver(definitions: readonly LanguageDefinition[]) {
  const labels = new Map<string, Match>();
  const basenames = new Map<string, Match>();
  const extensions = new Map<string, Match>();
  const interpreters = new Map<string, Match>();
  for (const language of definitions) {
    add(labels, language.id, language);
    for (const alias of language.aliases ?? []) {
      add(labels, alias.toLowerCase(), language);
    }
    for (const name of language.basenames ?? []) {
      add(basenames, name.toLowerCase(), language);
    }
    for (const extension of language.extensions ?? []) {
      add(extensions, extension.toLowerCase(), language);
    }
    for (const interpreter of language.interpreters ?? []) {
      add(interpreters, interpreter, language);
    }
  }

  function file(path: string): Match | undefined {
    const name = path
      .slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)
      .toLowerCase();
    const direct = basenames.get(name);
    if (direct !== undefined) {
      return direct;
    }

    for (let dot = name.indexOf("."); dot !== -1; dot = name.indexOf(".", dot + 1)) {
      const match = extensions.get(name.slice(dot));
      if (match !== undefined) {
        return match;
      }
    }
    return undefined;
  }

  return ({
    explicit,
    verifiedEmbedded,
    path,
    firstLine,
  }: LanguageEvidence): LanguageResolution => {
    const candidates: readonly [Evidence, Match | undefined][] = [
      ["explicit", explicit === undefined ? undefined : labels.get(explicit.toLowerCase())],
      [
        "embedded-verified",
        verifiedEmbedded === undefined ? undefined : labels.get(verifiedEmbedded.toLowerCase()),
      ],
      ["filename", path === undefined ? undefined : file(path)],
      [
        "shebang",
        firstLine === undefined ? undefined : interpreters.get(shebangInterpreter(firstLine) ?? ""),
      ],
    ];
    for (const [evidence, match] of candidates) {
      if (match === "ambiguous") {
        return { state: "ambiguous", evidence };
      }

      if (match !== undefined) {
        return { state: "resolved", language: match, evidence };
      }
    }
    return { state: "unknown" };
  };
}

function shebangInterpreter(line: string): string | undefined {
  if (line.length > 256) {
    return undefined;
  }

  const directive = /^#![ \t]*(\/(?:[^/\s]+\/)*)([\w.-]+)(?:[ \t]+([^\r\n]*))?\r?$/u.exec(line);
  if (directive?.[2] !== "env") {
    return directive?.[2];
  }

  return /^(?:-S[ \t]+)?([\w.-]+)(?:[ \t]|$)/u.exec(directive[3] ?? "")?.[1];
}

export const resolveLanguage = createLanguageResolver(languageDefinitions);

export function languageFromPath(path: string, firstLine?: string): string | undefined {
  const resolved = resolveLanguage(firstLine === undefined ? { path } : { path, firstLine });
  return resolved.state === "resolved" ? resolved.language.id : undefined;
}
