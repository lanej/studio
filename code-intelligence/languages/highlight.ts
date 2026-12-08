import { highlightCode } from "@earendil-works/pi-coding-agent";
import hljs from "highlight.js/lib/core.js";
import { languageDefinition } from "./resolve.ts";

export function isRegistrationFallback(grammar: NonNullable<ReturnType<typeof hljs.getLanguage>>): boolean {
  // Highlight.js 10.7 safe mode substitutes this shared definition when a factory throws.
  // Its real plaintext grammar also has this name, with the text and txt aliases.
  return grammar.name === "Plain text" && grammar.aliases === undefined;
}

export function registeredGrammar(id: string): string | undefined {
  const key = languageDefinition(id)?.highlight;
  const grammar = key === undefined ? undefined : hljs.getLanguage(key);
  return grammar === undefined || isRegistrationFallback(grammar) ? undefined : key;
}

export function highlightLanguage(source: string, id: string): string[] {
  const grammar = registeredGrammar(id);
  if (grammar === undefined && languageDefinition(id) === undefined) return source.split("\n");
  return highlightCode(source, grammar);
}
