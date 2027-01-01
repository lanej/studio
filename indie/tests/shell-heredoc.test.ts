import assert from "node:assert/strict";
import { test } from "node:test";
import { shellHeredocs, prepareShellHeredoc } from "../code-intelligence/shell-heredoc.ts";

await test("a quoted gh issue body keeps its Markdown source and subsequent shell commands", async () => {
  await prepareShellHeredoc();
  const header =
    "gh issue create --repo example/cli --title 'Support per-user CLI credentials' --body-file -";
  const body = [
    "",
    "## Problem",
    "",
    "Keep **credentials** scoped to `cli sign-in`.",
    "",
    "- Verify expiration",
    "  - Include the literal `EOF` in the transcript",
    "",
    "```sh",
    'printf "%s" "$USER"',
    "```",
    "",
  ].join("\n");
  const following = "printf 'issue created\\n'";
  const command = `${header} <<'EOF'\n${body}EOF\n${following}`;
  assert.deepEqual(shellHeredocs(command), {
    documents: [{ header, body, language: "markdown", startRow: 1, endRow: 12 }],
    following,
  });
});

await test("Markdown detection follows the stdin flag and the chosen delimiter", async () => {
  await prepareShellHeredoc();
  const header = "gh pr comment 42 -F -";
  const body = "## Review\n  - Nested item\nEOF\n";
  assert.deepEqual(
    shellHeredocs(`${header} <<-"NOTE"\n\t## Review\n\t  - Nested item\n\tEOF\n\tNOTE`),
    {
      documents: [{ header, body, language: "markdown", startRow: 1, endRow: 4 }],
      following: "",
    },
  );
  const edit = "gh issue edit 42 --body-file=-";
  assert.deepEqual(shellHeredocs(`${edit} <<BODY_END\nPlain body\nBODY_END`), {
    documents: [
      { header: edit, body: "Plain body\n", language: "markdown", startRow: 1, endRow: 2 },
    ],
    following: "",
  });
});

await test("only complete literal Markdown sent to gh on stdin qualifies", async () => {
  await prepareShellHeredoc();
  const header = "gh issue create --body-file -";
  for (const command of [
    "bash <<'EOF'\n# Run diagnostics\nprintf hello\nEOF",
    "gh api issues --input - <<'EOF'\n{}\nEOF",
    "gh issue create --title '--body-file -' <<'EOF'\n## Note\nEOF",
    "gh issue create --body-file report.md <<'EOF'\n## Note\nEOF",
    `${header} 3<<'EOF'\n## Note\nEOF`,
    `${header} <<'EOF' </dev/null\n## Note\nEOF`,
    `${header} <<EOF\nHello $USER\nEOF`,
    `${header} <<EOF\nHello $(whoami)\nEOF`,
    `${header} <<'EOF'\n## Still streaming\n`,
    `${header} <<'EOF'\n## Trailing space on delimiter\nEOF `,
  ]) {
    assert.equal(shellHeredocs(command), undefined, command);
  }
});

await test("explicit language markers use the syntax registry independent of their command", async () => {
  await prepareShellHeredoc();
  for (const [tag, language] of [
    ["SH", "bash"],
    ["Shell", "bash"],
    ["BaSh", "bash"],
    ["sQl", "sql"],
    ["MD", "markdown"],
    ["mArKdOwN", "markdown"],
    ["JS", "javascript"],
    ["TYPESCRIPT", "typescript"],
    ["PY", "python"],
    ["YML", "yaml"],
    ["FORTRAN", "fortran"],
    ["1C", "1c"],
  ] as const) {
    const header = `writer --template <<'${tag}'`;
    const body = "Value: $var and `expression`\n";
    assert.deepEqual(
      shellHeredocs(`${header}\n${body}${tag}`),
      {
        documents: [{ header, body, language, startRow: 1, endRow: 2 }],
        following: "",
      },
      tag,
    );
  }
});

await test("an unquoted language tag displays authored templates and takes precedence over the gh body", async () => {
  await prepareShellHeredoc();
  const sql = "gh issue create --body-file - <<SQL";
  const body = "SELECT $id, `column` FROM records;\n";
  const markdown = "cat <<-Md";
  const mdBody = "Here is `$HOME`.\n";
  assert.deepEqual(shellHeredocs(`${sql}\n${body}SQL\n${markdown}\n\t${mdBody}\tMd`), {
    documents: [
      { header: sql, body, language: "sql", startRow: 1, endRow: 2 },
      { header: markdown, body: mdBody, language: "markdown", startRow: 4, endRow: 5 },
    ],
    following: "",
  });
});

await test("output redirects before and after a marker remain visible with the tagged body", async () => {
  await prepareShellHeredoc();
  const body = "SELECT 1;\n";
  for (const header of [
    "cat > memo.txt <<'SQL'",
    "cat <<'SQL' > memo.txt",
    "cat <<'SQL' 2>&1 >> memo.txt",
    "cat <<'SQL' | psql",
  ]) {
    assert.deepEqual(shellHeredocs(`${header}\n${body}SQL\nprintf done`), {
      documents: [{ header, body, language: "sql", startRow: 1, endRow: 2 }],
      following: "printf done",
    });
  }
});

await test("cat heredocs use a literal output filename when the delimiter has no language", async () => {
  await prepareShellHeredoc();
  const body = "import json\nprint(json.dumps({'ready': True}))\n";
  for (const header of [
    "cat >> /private/tmp/atlantis-live-wif-policy.py <<'EOF'",
    "cat <<'EOF' > /tmp/policy.py",
    "cat <<'EOF' >| '/tmp/a policy.py'",
    'cat <<EOF 1>> "/tmp/a policy.py"',
    "cat <<'EOF' &> /tmp/policy.py",
    "cat <<'EOF' &>> /tmp/policy.py",
    "cat -- <<'EOF' > policy.py",
    "cat - > policy.py <<'EOF'",
    "cd /tmp && cat >> policy.py <<'EOF'",
    "cat > policy.py <<'EOF' 2> errors.json",
    "cat > previous.json <<'EOF' >> policy.py",
  ]) {
    assert.deepEqual(
      shellHeredocs(`${header}\n${body}EOF\nprintf done`),
      {
        documents: [{ header, body, language: "python", startRow: 1, endRow: 3 }],
        following: "printf done",
      },
      header,
    );
  }
  const header = "cat <<-'EOF' > config.json";
  assert.deepEqual(shellHeredocs(`${header}\n\t{"ready": true}\n\tEOF`), {
    documents: [{ header, body: '{"ready": true}\n', language: "json", startRow: 1, endRow: 2 }],
    following: "",
  });
});

await test("language markers take precedence over a cat output filename", async () => {
  await prepareShellHeredoc();
  for (const [header, marker, language] of [
    ["cat >> /private/tmp/atlantis-live-wif-policy.py <<'PY'", "PY", "python"],
    ["cat >> query.py <<'SQL'", "SQL", "sql"],
    ["cat > query.sql <<'PY'", "PY", "python"],
  ] as const) {
    assert.deepEqual(shellHeredocs(`${header}\nsource\n${marker}`), {
      documents: [{ header, body: "source\n", language, startRow: 1, endRow: 2 }],
      following: "",
    });
  }
});

await test("filename hints require cat stdin and its effective literal stdout destination", async () => {
  await prepareShellHeredoc();
  for (const header of [
    "python3 > result.json <<'EOF'",
    "cat other.py > policy.py <<'EOF'",
    "cat -n > policy.py <<'EOF'",
    "cat > policy.py other.txt <<'EOF'",
    "cat > policy.py -n <<'EOF'",
    "cat > policy.py --help <<'EOF'",
    "cat 2> errors.log other.txt > policy.py <<'EOF'",
    "cat -- -- > policy.py <<'EOF'",
    "cat 2> errors.py <<'EOF'",
    "cat 3> other.py <<'EOF'",
    "cat > previous.py <<'EOF' > current.txt",
    "cat > previous.py <<'EOF' > \"$target\"",
    "cat > previous.py <<'EOF' > *.py",
    "cat > previous.py <<'EOF' 1>&2",
    "cat > previous.py <<'EOF' >&-",
    "cat <<'EOF' > $(printf policy.py)",
    "cat > policy.py <<'EOF' </dev/null",
    "cat > policy.py 3<<'EOF'",
  ]) {
    const source = `${header}\nprint('ready')\nEOF`;
    assert.equal(shellHeredocs(source), undefined, source);
  }
  assert.equal(shellHeredocs("cat > policy.py <<'EOF'\nprint('still streaming')"), undefined);
});

await test("raw documents, shell commands and final output boundaries survive mixed previews", async () => {
  await prepareShellHeredoc();
  const raw = "cat <<'EOF'\n# Still raw\nEOF";
  const first = "cat <<'MD'";
  const second = "cat <<'PY'";
  const source = [
    raw,
    first,
    "## Hello",
    "MD",
    raw,
    "echo between",
    second,
    "print(1)",
    "PY",
    "echo after",
  ].join("\n");
  assert.deepEqual(shellHeredocs(source), {
    documents: [
      {
        header: `${raw}\n${first}`,
        body: "## Hello\n",
        language: "markdown",
        startRow: 4,
        endRow: 5,
      },
      {
        header: `${raw}\necho between\n${second}`,
        body: "print(1)\n",
        language: "python",
        startRow: 11,
        endRow: 12,
      },
    ],
    following: "echo after",
  });
});

await test("partial markers, unknown tags and redirected stdin keep their raw source", async () => {
  await prepareShellHeredoc();
  for (const source of [
    "cat <<'EOF_SQL'\nSELECT 1;\nEOF_SQL",
    "cat <<'report.sql'\nSELECT 1;\nreport.sql",
    "cat <<'SQL'\nSELECT 1;",
    "cat <<'SQL' </dev/null\nSELECT 1;\nSQL",
    "cat 2<<SQL\nSELECT 1;\nSQL",
    "cat <<SQL\nSELECT 1;\nSQL ",
    'echo "cat <<SQL"',
  ]) {
    assert.equal(shellHeredocs(source), undefined, source);
  }
});
