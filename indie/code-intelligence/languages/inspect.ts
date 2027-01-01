import { createRequire } from "node:module";
import { loadParserAsset } from "../tree-sitter.ts";
import { type CapabilityStatus, type DeclaredCapability, failureReason } from "./capability.ts";
import { highlightCore, isRegistrationFallback } from "./highlight.ts";
import { languageDefinition } from "./resolve.ts";

const require = createRequire(import.meta.url);

type HighlightStatus = DeclaredCapability<"highlight.js">;

export async function inspectHighlightAsset(asset: string): Promise<HighlightStatus> {
  const backend = "highlight.js";
  let grammar = highlightCore.getLanguage(asset);
  if (grammar === undefined) {
    try {
      require.resolve(`highlight.js/lib/languages/${asset}.js`);
    } catch (error) {
      return { state: "asset-unavailable", backend, asset, reason: failureReason(error) };
    }
    let loadError: unknown;
    try {
      await import("highlight.js");
    } catch (error) {
      loadError = error;
    }
    grammar = highlightCore.getLanguage(asset);
    if (grammar === undefined) {
      const reason =
        loadError === undefined
          ? "Grammar module exists but did not register"
          : failureReason(loadError);
      return { state: "failed-to-load", backend, asset, reason };
    }
  }

  if (isRegistrationFallback(grammar)) {
    return {
      state: "failed-to-load",
      backend,
      asset,
      reason: "Grammar registration fell back to plaintext",
    };
  }

  try {
    const highlighted = highlightCore.highlight("sample", {
      language: asset,
      ignoreIllegals: true,
    });
    if (highlighted.errorRaised !== undefined) {
      throw highlighted.errorRaised;
    }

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
      : inspectHighlightAsset(definition.highlight),
    definition?.parse === undefined
      ? ({ state: "not-declared" } as const)
      : loadParserAsset(definition.parse),
  ]);
  return { highlighting, parsing };
}
