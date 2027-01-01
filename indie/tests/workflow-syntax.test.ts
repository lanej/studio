import assert from "node:assert/strict";
import { test } from "node:test";
import { workflowRunLanguages } from "../code-intelligence/workflow-syntax.ts";

function languageAt(source: string, needle: string): string | undefined {
  const line = source.split("\n").findIndex((value) => value.includes(needle)) + 1;
  assert.ok(line > 0, `Missing fixture line: ${needle}`);
  return workflowRunLanguages(source).get(line);
}

await test("workflow source identifies the screenshot's shell fragments in a literal runner matrix", () => {
  const source = `name: Beads
jobs:
  beads-native:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: [ubuntu-latest]
    steps:
      - name: Install the pinned external Beads fixture
        run: |
          python3 "$RUNNER_TEMP/dotfiles/tools/beads/beads-service.py" install --no-start
      - name: Verify native admission and completion
        run: |
          manifest="$HOME/.local/share/beads-service/runtime.json"
          bun run test:beads-native
`;
  assert.equal(languageAt(source, 'python3 "$RUNNER_TEMP'), "bash");
  assert.equal(languageAt(source, 'manifest="$HOME'), "bash");
  assert.equal(languageAt(source, "bun run"), "bash");
  assert.equal(languageAt(source, "run: |"), undefined);
  assert.equal(languageAt(source, "name: Verify"), undefined);
});

await test("shell selection respects step, job and workflow defaults", () => {
  const source = `defaults:
  run:
    shell: pwsh
jobs:
  inherited:
    runs-on: ubuntu-latest
    steps:
      - run: |
          Write-Output inherited
  job-default:
    runs-on: windows-latest
    defaults:
      run:
        shell: bash --noprofile --norc -euo pipefail {0}
    steps:
      - run: |
          echo job-default
      - shell: python
        run: |
          print("step-default")
      - shell: \${{ inputs.shell }}
        run: |
          dynamic-shell
      - shell: unsupported-shell
        run: |
          unknown-shell
`;
  assert.equal(languageAt(source, "Write-Output inherited"), "powershell");
  assert.equal(languageAt(source, "echo job-default"), "bash");
  assert.equal(languageAt(source, 'print("step-default")'), "python");
  assert.equal(languageAt(source, "dynamic-shell"), undefined);
  assert.equal(languageAt(source, "unknown-shell"), undefined);
});

await test("runner defaults require a consistent supported operating system", () => {
  for (const [runner, language] of [
    ["ubuntu-24.04", "bash"],
    ["macos-latest", "bash"],
    ["windows-2025", "powershell"],
    ["[self-hosted, linux, x64]", "bash"],
    ["{group: private, labels: windows}", "powershell"],
    ["[self-hosted, custom-runner]", undefined],
    ["[linux, windows]", undefined],
    [`\${{ inputs.runner }}`, undefined],
  ]) {
    const source = `jobs:\n  check:\n    runs-on: ${runner ?? ""}\n    steps:\n      - run: |\n          runner-code\n`;
    assert.equal(languageAt(source, "runner-code"), language, runner);
  }
  const matrix = (values: string, extra = "") => `jobs:
  check:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: ${values}
${extra}    steps:
      - run: |
          matrix-code
`;
  assert.equal(languageAt(matrix("[ubuntu-latest, macos-latest]"), "matrix-code"), "bash");
  assert.equal(languageAt(matrix("[ubuntu-latest, windows-latest]"), "matrix-code"), undefined);
  assert.equal(
    languageAt(
      matrix("[ubuntu-latest]", "        include:\n          - os: windows-latest\n"),
      "matrix-code",
    ),
    undefined,
  );
  assert.equal(
    languageAt(
      matrix("[ubuntu-latest]", "        include:\n          - flavor: debug\n"),
      "matrix-code",
    ),
    "bash",
  );
});

await test("only physical block-scalar content receives the embedded language", () => {
  const source = `jobs:
  check:
    runs-on: ubuntu-latest
    env:
      run: |
        echo environment
    steps:
      - run: echo inline
      - run: "echo quoted"
      - run: |2- # strip final newline
          echo first
          echo second
        name: following-property
      - run: >+
          echo folded

          echo final`;
  for (const line of [
    "echo environment",
    "echo inline",
    "echo quoted",
    "run: |2-",
    "following-property",
  ]) {
    assert.equal(languageAt(source, line), undefined, line);
  }
  for (const line of ["echo first", "echo second", "echo folded", "echo final"]) {
    assert.equal(languageAt(source, line), "bash", line);
  }
  assert.equal(languageAt(source.replaceAll("\n", "\r\n"), "echo second"), "bash");
});

await test("invalid YAML and unresolved defaults retain ordinary YAML highlighting", () => {
  assert.equal(workflowRunLanguages("jobs: [").size, 0);
  assert.equal(workflowRunLanguages("jobs: {}\njobs: {}").size, 0);
  assert.equal(workflowRunLanguages("x".repeat(1024 * 1024 + 1)).size, 0);
  const source = `unresolved: &settings
  shell: python
defaults:
  run: *settings
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - run: |
          unresolved-default
      - shell: /bin/bash -e {0}
        run: |
          explicit-shell
`;
  assert.equal(languageAt(source, "unresolved-default"), undefined);
  assert.equal(languageAt(source, "explicit-shell"), "bash");
});
