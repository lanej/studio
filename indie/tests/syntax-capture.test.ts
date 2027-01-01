import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import hljs from "highlight.js/lib/core.js";
import { z } from "zod";
import { captureSyntax } from "../acceptance/syntax-capture.ts";
import manifest from "../package.json" with { type: "json" };
import sage from "../resources/sage-midnight.json" with { type: "json" };

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = join(root, "acceptance/syntax-capture.ts");
const bundledTheme = join(root, "resources/sage-midnight.json");
const receipt = z.object({
  schema: z.literal(1),
  mode: z.literal("native-component"),
  surface: z.enum(["codeblock", "tool-output"]),
  language: z.string(),
  width: z.number(),
  source: z.object({ sha256: z.string(), bytes: z.number() }),
  theme: z.object({ sha256: z.string(), name: z.string() }),
  highlight: z.object({ language: z.string(), grammar: z.string() }),
  native: z.object({
    engine: z.literal("highlight.js"),
    version: z.string(),
    pi: z.string(),
    pi_tui: z.string(),
  }),
  studio: z.object({ revision: z.string().regex(/^[0-9a-f]{40}$/u), dirty: z.boolean() }),
  ansi_rows: z.array(z.string()).min(1),
});
const sources = {
  bash: `name="return"\nprintf "%s" "\${name^^}"\n`,
  zsh: `name="return"\nprintf "%s" "\${(q)name}"\n`,
  python: 'name = "return"\nenabled = True\n',
  typescript: 'const name = "return";\nconst enabled = true;\n',
  json: '{\n  "name": "return",\n  "enabled": true\n}\n',
  toml: '[service]\nname = "return"\nenabled = true\n',
  yaml: 'service:\n  name: "return"\n  enabled: true\n',
};

async function temporary(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "studio-syntax-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function command(
  source: string,
  language: string,
  surface: string,
  theme = bundledTheme,
  width = 112,
) {
  return [
    cli,
    "--source",
    source,
    "--language",
    language,
    "--theme",
    theme,
    "--surface",
    surface,
    "--width",
    String(width),
  ];
}

function run(args: string[]) {
  const output = execFileSync(process.execPath, args, { cwd: root, encoding: "utf8" });
  // Parse the complete process output: scheduled host redraws must not append terminal bytes after the JSON.
  return receipt.parse(JSON.parse(output));
}

await test(
  "native syntax CLI captures both production surfaces for all declared languages",
  { timeout: 30000 },
  async (t) => {
    const directory = await temporary(t);
    const sourcePath = join(directory, "input.txt");
    const themeBytes = await readFile(bundledTheme);
    for (const [language, source] of Object.entries(sources)) {
      await writeFile(sourcePath, source);
      for (const surface of ["codeblock", "tool-output"] as const) {
        const captured = run(command(sourcePath, language, surface));
        assert.equal(captured.surface, surface);
        assert.equal(captured.language, language);
        assert.equal(captured.width, 112);
        assert.equal(
          captured.highlight.language,
          language === "zsh" && surface === "tool-output" ? "bash" : language,
        );
        if (language === "bash" || language === "zsh") {
          assert.equal(captured.highlight.grammar, "Bash");
        }

        assert.deepEqual(captured.source, {
          sha256: sha256(Buffer.from(source)),
          bytes: Buffer.byteLength(source),
        });
        assert.deepEqual(captured.theme, { sha256: sha256(themeBytes), name: "sage-midnight" });
        assert.deepEqual(captured.native, {
          engine: "highlight.js",
          version: manifest.dependencies["highlight.js"],
          pi: manifest.devDependencies["@earendil-works/pi-coding-agent"],
          pi_tui: manifest.devDependencies["@earendil-works/pi-tui"],
        });
        const plain = captured.ansi_rows.map(stripTerminalSequences);
        for (const line of source.trimEnd().split("\n")) {
          assert.ok(
            plain.some((row) => row.includes(line)),
            `${language}/${surface}: ${line}`,
          );
        }
        // An independently specified lichen string remains a string even when its contents spell an exit keyword.
        const stringRow = captured.ansi_rows.find((row) => row.includes('"return"'));
        assert.ok(stringRow !== undefined);
        assert.ok(
          stringRow.includes('\x1b[38;2;183;203;145m"return"'),
          `${language}/${surface}: ${stringRow}`,
        );
        if (surface === "tool-output") {
          assert.ok(plain.some((row) => row.includes("read syntax-fixture.")));
          assert.ok(
            stringRow.includes("\x1b[48;2;18;29;24m"),
            "Native successful read supplies its tool background",
          );
        } else {
          assert.ok(
            !stringRow.includes("\x1b[48;"),
            "Native assistant code inherits the terminal background",
          );
        }

        assert.ok(captured.ansi_rows.every((row) => visibleWidth(row) <= captured.width));
      }
    }
  },
);

await test("production components distinguish code and data syntax from literal counterexamples", async (t) => {
  const directory = await temporary(t);
  const sourcePath = join(directory, "input.txt");
  const fixtures = [
    {
      language: "json",
      source: String.raw`{"return":"raise","message":"left\nright","literal":"\\n"}`,
      checks: [
        { anchor: '"return":"raise"', ink: "143;185;168", text: '"return"' },
        { anchor: '"return":"raise"', ink: "183;203;145", text: '"raise"' },
        { anchor: String.raw`"message":"left\nright"`, ink: "232;200;139", text: "\\n" },
        { anchor: String.raw`"literal":"\\n"`, ink: "183;203;145", text: 'n"' },
      ],
    },
    {
      language: "toml",
      source: String.raw`[["quoted.section".bare]]
return = "raise"
message = "left\nright"
literal = 'left\nright'`,
      checks: [
        { anchor: '[["quoted.section".bare]]', ink: "215;223;217", text: '[["' },
        { anchor: '[["quoted.section".bare]]', ink: "172;200;183", text: "quoted.section" },
        { anchor: '[["quoted.section".bare]]', ink: "215;223;217", text: '".' },
        { anchor: 'return = "raise"', ink: "143;185;168", text: "return" },
        { anchor: String.raw`message = "left\nright"`, ink: "232;200;139", text: "\\n" },
        { anchor: String.raw`literal = 'left\nright'`, ink: "183;203;145", text: "'left\\nright'" },
      ],
    },
    {
      language: "yaml",
      source: String.raw`defaults: &base
  return: "raise"
  escape: "left\nright"
  literal: 'left\nright'
  plain: text ~ &base \n
  tilde_text: ~ trailing
  comma_text: ~, trailing
  bracket_text: ~]
  brace_text: ~}
copy: *base
empty: ~`,
      checks: [
        { anchor: "defaults: &base", ink: "215;223;217", text: ": &" },
        { anchor: "defaults: &base", ink: "143;185;168", text: "base" },
        { anchor: "copy: *base", ink: "215;223;217", text: ": *" },
        { anchor: "copy: *base", ink: "143;185;168", text: "base" },
        { anchor: 'return: "raise"', ink: "143;185;168", text: "return" },
        { anchor: String.raw`escape: "left\nright"`, ink: "232;200;139", text: "\\n" },
        { anchor: String.raw`literal: 'left\nright'`, ink: "183;203;145", text: "'left\\nright'" },
        {
          anchor: String.raw`plain: text ~ &base \n`,
          ink: "183;203;145",
          text: "text ~ &base \\n",
        },
        { anchor: "tilde_text: ~ trailing", ink: "183;203;145", text: "~ trailing" },
        { anchor: "comma_text: ~, trailing", ink: "183;203;145", text: "~, trailing" },
        { anchor: "bracket_text: ~]", ink: "183;203;145", text: "~]" },
        { anchor: "brace_text: ~}", ink: "183;203;145", text: "~}" },
        { anchor: "empty: ~", ink: "216;157;174", text: "~" },
      ],
    },
    {
      language: "typescript",
      exits: ["return"],
      source: `function send(p: Parcel) { return \`cost \${p.cost()}\\n\`; }`,
      checks: [
        { anchor: "p: Parcel", ink: "183;189;227", text: "Parcel" },
        { anchor: "p.cost()", ink: "140;197;204", text: "cost" },
        { anchor: "p.cost()", ink: "232;200;139", text: "${" },
        { anchor: "p.cost()", ink: "232;200;139", text: "}" },
        { anchor: "p.cost()", ink: "232;200;139", text: "\\n" },
      ],
    },
    {
      language: "python",
      exits: ["raise"],
      source:
        '@cached(enabled=True)\ndef send(p: Parcel):\n    raise InvalidParcel(f"cost {p.cost()}\\n")',
      checks: [
        { anchor: "p: Parcel", ink: "183;189;227", text: "Parcel" },
        { anchor: "p.cost()", ink: "140;197;204", text: "cost" },
        { anchor: "@cached", ink: "140;197;204", text: "@cached" },
        { anchor: "raise InvalidParcel", ink: "183;189;227", text: "InvalidParcel" },
        { anchor: "p.cost()", ink: "232;200;139", text: "{" },
        { anchor: "p.cost()", ink: "232;200;139", text: "}" },
        { anchor: "p.cost()", ink: "232;200;139", text: "\\n" },
      ],
    },
    {
      language: "typescript",
      source: 'const labels = {return: "raise", name: "return"};',
      checks: [
        { anchor: 'const labels = {return: "raise"', ink: "143;185;168", text: "return" },
        { anchor: 'const labels = {return: "raise"', ink: "183;203;145", text: '"return"' },
      ],
    },
  ];
  for (const fixture of fixtures) {
    await writeFile(sourcePath, fixture.source);
    for (const surface of ["codeblock", "tool-output"]) {
      const captured = await captureSyntax({
        source: sourcePath,
        language: fixture.language,
        theme: bundledTheme,
        surface,
        width: 112,
      });
      for (const check of fixture.checks) {
        const rows = captured.ansi_rows.filter((row) =>
          stripTerminalSequences(row).includes(check.anchor),
        );
        assert.equal(rows.length, 1, `${fixture.language}/${surface}: ${check.anchor}`);
        assert.ok(
          rows[0]?.includes(`\x1b[38;2;${check.ink}m${check.text}`) === true,
          `${fixture.language}/${surface}: ${check.text}`,
        );
      }
      const exits = captured.ansi_rows.flatMap((row) =>
        row
          .split("\x1b[38;2;221;167;131m")
          .slice(1)
          .map((span) => span.split("\x1b", 1)[0]),
      );
      assert.deepEqual(exits, fixture.exits ?? [], fixture.language);
    }
  }
});

await test("native capture keeps syntax ink, wrapping and read backgrounds in 256 colors", async (t) => {
  const directory = await temporary(t);
  const sourcePath = join(directory, "input.txt");
  const source = 'const café = "return with λ";\r\n';
  await writeFile(sourcePath, source);
  for (const surface of ["codeblock", "tool-output"] as const) {
    const captured = await captureSyntax({
      source: sourcePath,
      language: "typescript",
      theme: bundledTheme,
      surface,
      colorMode: "256color",
      width: 42,
    });
    const stringRow = captured.ansi_rows.find((row) => row.includes('"return with λ"'));
    assert.ok(stringRow !== undefined, surface);
    const segments = stringRow.split("\x1b[").slice(1);
    assert.ok(
      segments.some((segment) => /^38;5;\d+m"return with λ"/u.test(segment)),
      surface,
    );
    assert.equal(
      segments.some((segment) => /^48;5;\d+m/u.test(segment)),
      surface === "tool-output",
      surface,
    );
    assert.equal(captured.source.sha256, sha256(Buffer.from(source)));
    assert.ok(captured.ansi_rows.every((row) => visibleWidth(row) <= 42));
  }
});

await test(
  "the explicit theme and source bytes affect native CLI output, including native wrapping",
  { timeout: 30000 },
  async (t) => {
    const directory = await temporary(t);
    const sourcePath = join(directory, "input.txt");
    const themePath = join(directory, "theme.json");
    const source = 'const message = "return and ``` stay data";\n';
    await writeFile(sourcePath, source);
    const edited = {
      ...sage,
      name: "capture-edited",
      colors: { ...sage.colors, syntaxString: "#123456" },
    };
    await writeFile(themePath, JSON.stringify(edited));
    for (const surface of ["codeblock", "tool-output"]) {
      const original = run(command(sourcePath, "typescript", surface));
      const changed = run(command(sourcePath, "typescript", surface, themePath));
      assert.equal(changed.source.sha256, original.source.sha256);
      assert.equal(changed.theme.sha256, sha256(await readFile(themePath)));
      assert.notEqual(changed.theme.sha256, original.theme.sha256);
      assert.equal(changed.theme.name, "capture-edited");
      assert.ok(
        changed.ansi_rows.some((row) =>
          row.includes('\x1b[38;2;18;52;86m"return and ``` stay data"'),
        ),
      );
      const narrow = run(command(sourcePath, "typescript", surface, themePath, 24));
      assert.equal(narrow.width, 24);
      assert.equal(narrow.source.sha256, original.source.sha256);
      assert.ok(narrow.ansi_rows.every((row) => visibleWidth(row) <= 24));
      assert.ok(
        !narrow.ansi_rows.some((row) => stripTerminalSequences(row).includes(source.trimEnd())),
      );
    }
    await writeFile(sourcePath, `${source}const enabled = false;\n`);
    const changedSource = run(command(sourcePath, "typescript", "codeblock"));
    assert.equal(changedSource.source.sha256, sha256(await readFile(sourcePath)));
    assert.ok(
      changedSource.ansi_rows.some((row) =>
        stripTerminalSequences(row).includes("const enabled = false;"),
      ),
    );
  },
);

await test(
  "native highlighter failures and invalid CLI requests cannot report successful plaintext captures",
  { timeout: 30000 },
  async (t) => {
    const directory = await temporary(t);
    const sourcePath = join(directory, "input.json");
    await writeFile(sourcePath, sources.json);
    const options = {
      source: sourcePath,
      language: "json",
      surface: "codeblock",
      theme: bundledTheme,
      width: 112,
    };
    assert.ok((await captureSyntax(options)).ansi_rows.length > 0);
    const originalHighlight = hljs.highlight;
    try {
      hljs.highlight = () => {
        throw new Error("controlled native highlighter failure");
      };
      for (const surface of ["codeblock", "tool-output"]) {
        await assert.rejects(
          captureSyntax({ ...options, surface }),
          /Native highlighting did not complete/u,
        );
      }
    } finally {
      hljs.highlight = originalHighlight;
    }
    const originalGrammar = hljs.getLanguage("json")?.rawDefinition;
    assert.ok(originalGrammar !== undefined);
    try {
      hljs.registerLanguage("json", () => ({
        contains: [
          {
            begin: /return/u,
            "on:begin"() {
              throw new Error("controlled grammar failure");
            },
          },
        ],
      }));
      await assert.rejects(captureSyntax(options), /controlled grammar failure/u);
    } finally {
      hljs.registerLanguage("json", originalGrammar);
    }
    try {
      hljs.registerLanguage("json", () => {
        throw new Error("controlled grammar registration failure");
      });
      await assert.rejects(captureSyntax(options), /Native grammar unavailable: json/u);
    } finally {
      hljs.registerLanguage("json", originalGrammar);
    }
    for (const args of [
      command(sourcePath, "not-a-language", "codeblock"),
      command(sourcePath, "json", "not-a-surface"),
      command(sourcePath, "json", "codeblock", bundledTheme, 0),
      command(sourcePath, "json", "codeblock", join(directory, "missing-theme.json")),
    ]) {
      const failed = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" });
      assert.equal(failed.status, 1);
      assert.equal(failed.stdout, "");
      assert.ok(failed.stderr.length > 0);
    }
  },
);
