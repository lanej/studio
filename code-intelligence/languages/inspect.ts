import { createRequire } from "node:module";
import hljs from "highlight.js/lib/core.js";
import { loadParserAsset } from "../tree-sitter.ts";
import { type CapabilityStatus, type DeclaredCapability, failureReason } from "./capability.ts";
import { languageDefinition } from "./resolve.ts";

const require = createRequire(import.meta.url);
type HighlightStatus = DeclaredCapability<"highlight.js">;

async function inspectHighlighter(asset: string): Promise<HighlightStatus> {
  const backend = "highlight.js";
  if (hljs.getLanguage(asset) === undefined) {
    try {
      await import("highlight.js");
    } catch (error) {
      return { state: "failed-to-load", backend, asset, reason: failureReason(error) };
    }
    if (hljs.getLanguage(asset) === undefined) {
      try {
        require.resolve(`highlight.js/lib/languages/${asset}.js`);
      } catch (error) {
        return { state: "asset-unavailable", backend, asset, reason: failureReason(error) };
      }
      return { state: "failed-to-load", backend, asset, reason: "Grammar module exists but did not register" };
    }
  }
  try {
    const highlighted = hljs.highlight("sample", { language: asset, ignoreIllegals: true });
    if (highlighted.errorRaised !== undefined) throw highlighted.errorRaised;
    return { state: "ready", backend, asset };
  } catch (error) {
    return { state: "failed-to-load", backend, asset, reason: failureReason(error) };
  }
}

export async function inspectLanguageCapabilities(id: string): Promise<{
  readonly highlighting: CapabilityStatus<"highlight.js">;
  readonly parsing: CapabilityStatus<"tree-sitter">;
}> {
  const definition = languageDefinition(id);
  const [highlighting, parsing] = await Promise.all([
    definition?.highlight === undefined
      ? ({ state: "not-declared" } as const)
      : inspectHighlighter(definition.highlight),
    definition?.parse === undefined ? ({ state: "not-declared" } as const) : loadParserAsset(definition.parse),
  ]);
  return { highlighting, parsing };
}
