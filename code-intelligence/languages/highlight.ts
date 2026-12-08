import { highlightCode } from "@earendil-works/pi-coding-agent";
import hljs from "highlight.js/lib/core.js";
import { languageDefinition } from "./resolve.ts";

export function registeredGrammar(id: string): string | undefined {
  const grammar = languageDefinition(id)?.highlight;
  return grammar !== undefined && hljs.getLanguage(grammar) !== undefined ? grammar : undefined;
}

export function highlightLanguage(source: string, id: string): string[] {
  const grammar = registeredGrammar(id);
  // Pi's unspecified-language path runs automatic detection.
  return grammar === undefined ? source.split("\n") : highlightCode(source, grammar);
}
