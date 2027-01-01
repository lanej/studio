import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import { shellCallOutputMode } from "../model-tools/shell.ts";

const supported = process.platform === "darwin" || process.platform === "linux";
const operations = createLocalBashOperations({ shellPath: "/bin/sh" });
const captureEnvironment = {
  ...process.env,
  NO_COLOR: "",
  TERM: "xterm-256color",
  STUDIO_SHELL_OUTPUT: "",
};

await test("only a transcript shell defaults to terminal output", () => {
  assert.equal(shellCallOutputMode(undefined, { mode: "tui" }, "abc"), "terminal");
  for (const mode of ["rpc", "print", "json"]) {
    assert.equal(shellCallOutputMode(undefined, { mode }, "abc"), undefined);
  }
  assert.equal(shellCallOutputMode(undefined, { mode: "tui" }, "abc/1"), undefined);
  assert.equal(shellCallOutputMode("pipe", { mode: "tui" }, "abc"), "pipe");
});

await test(
  "terminal capture keeps stdin closed, pipeline and redirected data clean and the shell exit code intact",
  { skip: !supported },
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-output-"));
    try {
      const chunks: Buffer[] = [];
      const command = [
        "test -t 1 && test -t 2 && ! test -t 0 || exit 3",
        "if read -r line; then exit 4; fi",
        "if (: < /dev/tty) 2>/dev/null; then exit 5; fi",
        'probe() { if test -t 1; then printf "\\033[32mcolor\\033[m\\n"; else printf "plain\\n"; fi; }',
        "probe",
        "probe | cat",
        "probe > saved",
        'printf "err\\tline\\rX\\n" >&2',
        "exit 7",
      ].join("\n");
      const { exitCode } = await operations.exec(command, cwd, {
        terminalOutput: true,
        env: captureEnvironment,
        onData: (data) => {
          chunks.push(data);
        },
      });
      assert.equal(exitCode, 7);
      assert.equal(Buffer.concat(chunks).toString(), "\x1b[32mcolor\x1b[m\nplain\nerr\tline\rX\n");
      assert.equal(await readFile(join(cwd, "saved"), "utf8"), "plain\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

await test(
  "the output terminal honors opt-outs and leaves inherited piped execution alone",
  { skip: !supported },
  async () => {
    for (const [terminalOutput, env] of [
      [false, captureEnvironment],
      [true, { ...captureEnvironment, NO_COLOR: "1" }],
      [true, { ...captureEnvironment, TERM: "dumb" }],
      [true, { ...captureEnvironment, STUDIO_SHELL_OUTPUT: "pipe" }],
    ] as const) {
      const { exitCode } = await operations.exec(
        "! test -t 0 && ! test -t 1 && ! test -t 2",
        process.cwd(),
        {
          terminalOutput,
          env,
          onData() {},
        },
      );
      assert.equal(exitCode, 0);
    }
  },
);

await test(
  "terminal capture drains the inherited output of an active background writer and retains timeout and cancellation",
  { skip: !supported },
  async () => {
    const chunks: Buffer[] = [];
    const options = {
      terminalOutput: true,
      env: captureEnvironment,
      onData(data: Buffer) {
        chunks.push(data);
      },
    };
    const cwd = await mkdtemp(join(tmpdir(), "studio-writer-"));
    try {
      // The leader exits only after the writer has opened its inherited terminal.
      // The final marker is emitted only after the leader's PID has disappeared.
      const command = [
        "mkfifo ready || exit 1",
        "leader=$$",
        "(",
        "  printf 'ready\\n' > ready",
        '  while kill -0 "$leader" 2>/dev/null; do printf .; done',
        "  printf 'tail-after-exit\\n'",
        ") &",
        "read -r marker < ready",
      ].join("\n");
      const result = await operations.exec(command, cwd, { ...options, timeout: 10 });
      assert.equal(result.exitCode, 0);
      assert.match(Buffer.concat(chunks).toString(), /^\.*tail-after-exit\n$/u);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
    await assert.rejects(
      operations.exec("sleep 10", process.cwd(), { ...options, timeout: 0.15 }),
      /timeout:0\.15/u,
    );
    const controller = new AbortController();
    await assert.rejects(
      operations.exec("echo ready; sleep 10", process.cwd(), {
        ...options,
        signal: controller.signal,
        onData() {
          controller.abort();
        },
      }),
      /aborted/u,
    );
  },
);
