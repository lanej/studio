import { createRequire } from "node:module";
import { Language, Parser, type Node as SyntaxNode, type Tree } from "@vscode/tree-sitter-wasm";

import { type DeclaredCapability, failureReason } from "./languages/capability.ts";
import { languageDefinitions } from "./languages/registry.ts";
import { languageDefinition, resolveLanguage } from "./languages/resolve.ts";

export type { SyntaxNode };
export const maxSyntaxSourceBytes = 1024 * 1024;

function parserAssetFor(path: string): string | undefined {
  const resolved = resolveLanguage({ path });
  return resolved.state === "resolved" ? resolved.language.parse : undefined;
}

export function supportsSyntax(path: string): boolean {
  return parserAssetFor(path) !== undefined;
}

const require = createRequire(import.meta.url);
const declaredAssets = new Set(
  languageDefinitions.flatMap(({ parse }) => (parse === undefined ? [] : [parse])),
);

type ParserStatus = DeclaredCapability<"tree-sitter">;

type ParserLoad =
  | Exclude<ParserStatus, { state: "ready" }>
  | (Extract<ParserStatus, { state: "ready" }> & { language: Language });

const languages = new Map<string, Promise<ParserLoad>>();
let initialized: Promise<void> | undefined;

async function openGrammar(asset: string): Promise<ParserLoad> {
  const backend = "tree-sitter";
  let grammarPath: string;
  let runtimePath: string;
  try {
    grammarPath = require.resolve(asset);
    runtimePath = require.resolve("@vscode/tree-sitter-wasm/wasm/tree-sitter.wasm");
  } catch (error) {
    return { state: "asset-unavailable", backend, asset, reason: failureReason(error) };
  }
  let parser: Parser | undefined;
  try {
    initialized ??= Parser.init({ locateFile: () => runtimePath });
    await initialized;
    const language = await Language.load(grammarPath);
    parser = new Parser();
    parser.setLanguage(language);
    return { state: "ready", backend, asset, language };
  } catch (error) {
    return { state: "failed-to-load", backend, asset, reason: failureReason(error) };
  } finally {
    parser?.delete();
  }
}

function cachedGrammar(asset: string): Promise<ParserLoad> {
  const cached = languages.get(asset);
  if (cached !== undefined) {
    return cached;
  }

  const loaded = openGrammar(asset);
  if (declaredAssets.has(asset)) {
    languages.set(asset, loaded);
  }

  return loaded;
}

export async function loadParserAsset(asset: string): Promise<ParserStatus> {
  const result = await cachedGrammar(asset);

  return result.state === "ready"
    ? { state: result.state, backend: result.backend, asset: result.asset }
    : result;
}

export async function loadLanguage(id: string): Promise<Language> {
  const asset = languageDefinition(id)?.parse;
  if (asset === undefined) {
    throw new Error(`Tree-sitter parser not declared for ${id}`);
  }

  const result = await cachedGrammar(asset);
  if (result.state !== "ready") {
    throw new Error(result.reason);
  }

  return result.language;
}

/** Consume these nodes synchronously. Their WASM trees are released after the callback. */
export async function withSyntaxTrees<T>(
  path: string,
  before: string,
  after: string,
  visit: (beforeRoot: SyntaxNode, afterRoot: SyntaxNode) => T,
): Promise<T | undefined> {
  const asset = parserAssetFor(path);
  if (
    asset === undefined ||
    Buffer.byteLength(before) > maxSyntaxSourceBytes ||
    Buffer.byteLength(after) > maxSyntaxSourceBytes
  ) {
    return undefined;
  }

  let parser: Parser | undefined;
  let oldTree: Tree | null = null;
  let newTree: Tree | null = null;
  try {
    const loaded = await cachedGrammar(asset);
    if (loaded.state !== "ready") {
      return undefined;
    }

    parser = new Parser();
    parser.setLanguage(loaded.language);
    const deadline = performance.now() + 100;
    const options = { progressCallback: () => performance.now() >= deadline };
    oldTree = parser.parse(before, null, options);
    if (oldTree === null) {
      return undefined;
    }

    newTree = parser.parse(after, null, options);
    if (newTree === null) {
      return undefined;
    }

    return visit(oldTree.rootNode, newTree.rootNode);
  } catch {
    // Syntax decoration is optional, including when an installed grammar fails to load.
    return undefined;
  } finally {
    newTree?.delete();
    oldTree?.delete();
    parser?.delete();
  }
}
