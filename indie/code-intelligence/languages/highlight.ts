import { highlightCode } from "@earendil-works/pi-coding-agent";
import { createRequire } from "node:module";
import { languageDefinition } from "./resolve.ts";

const requireCore: (id: "highlight.js/lib/core.js") => typeof import("highlight.js") =
  createRequire(import.meta.url);
export const highlightCore = requireCore("highlight.js/lib/core.js");

export function isRegistrationFallback(
  grammar: NonNullable<ReturnType<typeof highlightCore.getLanguage>>,
): boolean {
  // Highlight.js 10.7 safe mode substitutes this shared definition when a factory throws.
  // Its real plaintext grammar also has this name, with the text and txt aliases.
  return grammar.name === "Plain text" && grammar.aliases === undefined;
}

export function registeredGrammar(id: string): string | undefined {
  const key = languageDefinition(id)?.highlight;
  const grammar = key === undefined ? undefined : highlightCore.getLanguage(key);
  return grammar === undefined || isRegistrationFallback(grammar) ? undefined : key;
}

export function highlightLanguage(source: string, id: string): string[] {
  const grammar = registeredGrammar(id);
  if (grammar === undefined && languageDefinition(id) === undefined) {
    return source.split("\n");
  }

  return highlightCode(source, grammar);
}

// Bare scalars are also ordinary terminal output. Validate the entire document,
// then color the original text so duplicate keys and large integers survive.
export function isJsonDocument(text: string): boolean {
  if (text.length > 50_000) {
    return false;
  }

  const first = text.trimStart()[0];
  if ((first !== "{" && first !== "[") || Buffer.byteLength(text) > 50_000) {
    return false;
  }

  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
