import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { getLanguageFromPath } from "@earendil-works/pi-coding-agent";
import { highlightLanguage } from "../code-intelligence/languages/highlight.ts";
import {
  inspectHighlightAsset,
  inspectLanguageCapabilities,
} from "../code-intelligence/languages/inspect.ts";
import { languageDefinitions } from "../code-intelligence/languages/registry.ts";
import { createLanguageResolver, resolveLanguage } from "../code-intelligence/languages/resolve.ts";
import { loadParserAsset, withSyntaxTrees } from "../code-intelligence/tree-sitter.ts";

await test("language resolution records the strongest trusted evidence", () => {
  const cases = [
    [{ path: "/work/Dockerfile" }, "dockerfile", "filename"],
    [{ path: "C:\\work\\View.TSX" }, "tsx", "filename"],
    [{ path: "context.d.ts" }, "typescript", "filename"],
    [{ explicit: "PY", verifiedEmbedded: "bash", path: "build.yml" }, "python", "explicit"],
    [
      { explicit: "invalid", verifiedEmbedded: "Bash", path: "build.yml" },
      "bash",
      "embedded-verified",
    ],
    [{ path: "build.yml", firstLine: "#!/usr/bin/env python3" }, "yaml", "filename"],
    [{ path: "build", firstLine: "#!/usr/bin/env -S python3 -u\r" }, "python", "shebang"],
    [{ path: "build", firstLine: "#!/bin/zsh" }, "zsh", "shebang"],
  ] as const;
  for (const [input, language, evidence] of cases) {
    const resolution = resolveLanguage(input);
    assert.equal(resolution.state, "resolved", JSON.stringify(input));
    assert.equal(resolution.language.id, language);
    assert.equal(resolution.evidence, evidence);
  }
  assert.deepEqual(resolveLanguage({ path: "README.unknown", firstLine: "command python3" }), {
    state: "unknown",
  });
  assert.deepEqual(resolveLanguage({ firstLine: "#!/usr/bin/env -i python3" }), {
    state: "unknown",
  });
});

await test("exact basename and longest suffix win, and conflicting aliases resolve to plaintext", () => {
  const resolve = createLanguageResolver([
    { id: "short", extensions: [".ts"], aliases: ["shared"] },
    { id: "compound", extensions: [".d.ts"], aliases: ["SHARED"] },
    { id: "name", basenames: ["fixture.d.ts"] },
  ]);
  const id = (path: string) => {
    const result = resolve({ path });
    return result.state === "resolved" ? result.language.id : undefined;
  };
  assert.equal(id("dir/fixture.d.ts"), "name");
  assert.equal(id("shim.d.ts"), "compound");
  assert.equal(id("shim.ts"), "short");
  assert.deepEqual(resolve({ explicit: "shared", path: "shim.ts" }), {
    state: "ambiguous",
    evidence: "explicit",
  });
});

await test("all declared aliases and file selectors resolve without collisions", () => {
  for (const entry of languageDefinitions) {
    for (const explicit of [entry.id, ...(entry.aliases ?? [])]) {
      const result = resolveLanguage({ explicit });
      assert.equal(result.state, "resolved", explicit);
      assert.equal(result.language.id, entry.id, explicit);
    }
    for (const path of [
      ...(entry.basenames ?? []),
      ...(entry.extensions ?? []).map((suffix) => `fixture${suffix}`),
    ]) {
      const result = resolveLanguage({ path });
      assert.equal(result.state, "resolved", path);
      assert.equal(result.language.id, entry.id, path);
    }
  }
  for (const path of ["view.tsx", "profile.zsh", "fixture.html", "settings.toml"]) {
    const result = resolveLanguage({ path });
    assert.equal(result.state, "resolved", path);
    const piLanguage = getLanguageFromPath(path);
    assert.notEqual(piLanguage, undefined, path);
    const grammar = path.endsWith(".html") ? "xml" : path.endsWith(".toml") ? "ini" : piLanguage;
    assert.equal(result.language.highlight, grammar, path);
  }
});

await test("TSX resolves to the JSX-aware parser while using Pi's TypeScript grammar", async () => {
  const source = 'const Café = () => <div title="λ">{1}</div>;\r\n';
  const updated = source.replace("{1}", "{2}");
  const parsed = await withSyntaxTrees("View.tsx", source, updated, (before, after) => ({
    original: before.descendantsOfType("jsx_element")[0]?.text,
    updated: after.descendantsOfType("jsx_element")[0]?.text,
  }));
  assert.deepEqual(parsed, {
    original: '<div title="λ">{1}</div>',
    updated: '<div title="λ">{2}</div>',
  });
  const capabilities = await inspectLanguageCapabilities("tsx");
  assert.deepEqual(capabilities.highlighting, {
    state: "ready",
    backend: "highlight.js",
    asset: "typescript",
  });
  assert.equal(capabilities.parsing.state, "ready");
  assert.match(capabilities.parsing.asset, /tree-sitter-tsx\.wasm$/u);
  assert.equal(
    await withSyntaxTrees("View.tsx", "x".repeat(1024 * 1024 + 1), updated, () => "parsed"),
    undefined,
  );
});

await test("lexical and structural capabilities distinguish absent, missing and invalid assets", async () => {
  assert.deepEqual(await inspectLanguageCapabilities("yaml"), {
    highlighting: { state: "ready", backend: "highlight.js", asset: "yaml" },
    parsing: { state: "not-declared" },
  });
  assert.deepEqual(await inspectLanguageCapabilities("unknown"), {
    highlighting: { state: "not-declared" },
    parsing: { state: "not-declared" },
  });
  const missingHighlight = await inspectHighlightAsset("missing-fixture-grammar");
  assert.equal(missingHighlight.state, "asset-unavailable");
  assert.equal((await inspectLanguageCapabilities("plaintext")).highlighting.state, "ready");
  assert.equal((await inspectLanguageCapabilities("toml")).highlighting.state, "ready");
  const missing = await loadParserAsset("@vscode/tree-sitter-wasm/wasm/missing-test-grammar.wasm");
  const invalid = await loadParserAsset("../package.json");
  assert.equal(missing.state, "asset-unavailable");
  assert.equal(invalid.state, "failed-to-load");
  assert.notEqual(invalid.reason, "");
  assert.deepEqual(highlightLanguage('const Café = "λ";\r\n', "unknown"), [
    'const Café = "λ";\r',
    "",
  ]);
});

await test("a failed lexical registration keeps TSX parsing ready and paints plaintext", () => {
  const source = `
import assert from "node:assert/strict";
import hljs from "highlight.js";
import { highlightCode } from "@earendil-works/pi-coding-agent";
import { loadThemeFromPath, setThemeInstance } from "./node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { highlightLanguage } from "./code-intelligence/languages/highlight.ts";
import { inspectLanguageCapabilities } from "./code-intelligence/languages/inspect.ts";
if (process.argv[1] === "throw") {
  hljs.registerLanguage("typescript", () => { throw new Error("fixture grammar factory failed"); });
} else {
  hljs.unregisterLanguage("typescript");
}
const { highlighting, parsing } = await inspectLanguageCapabilities("tsx");
assert.equal(highlighting.state, "failed-to-load", JSON.stringify(highlighting));
assert.equal(parsing.state, "ready", JSON.stringify(parsing));
setThemeInstance(loadThemeFromPath("resources/sage-midnight.json", "truecolor"));
const fallback = highlightCode("const answer = 42;");
assert.deepEqual(highlightLanguage("const answer = 42;", "tsx"), fallback);
assert.deepEqual(highlightLanguage("const answer = 42;", "fish"), fallback);
assert.match(fallback[0], /^\\x1b\\[38;2;/u);
`;
  for (const scenario of ["throw", "unregistered"]) {
    execFileSync(process.execPath, ["-e", source, scenario], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      stdio: "pipe",
    });
  }
});
