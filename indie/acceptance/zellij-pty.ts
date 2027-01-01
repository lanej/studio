import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { processFailure } from "../process.ts";
import { NativePty } from "./native-pty.ts";

const execute = promisify(execFile);

export class ZellijPty {
  readonly pty: NativePty;

  constructor(
    readonly binary: string,
    private readonly env: NodeJS.ProcessEnv,
    readonly name: string,
    columns = 120,
    private readonly options: { signal?: AbortSignal; attachOnly?: boolean } = {},
  ) {
    this.pty = new NativePty(
      [binary, "attach", ...(options.attachOnly === true ? [] : ["--create"]), name],
      {
        cwd: env["HOME"] ?? "/tmp",
        env,
        columns,
        rows: 32,
      },
    );
  }

  get output(): Buffer {
    return this.pty.raw;
  }

  async send(data: string | Uint8Array): Promise<void> {
    this.pty.send(data);
    await this.pty.pump(80);
  }

  async resize(columns: number): Promise<void> {
    this.pty.resize(columns, 32);
    await this.pty.pump(400);
  }

  async until<T>(
    description: string,
    predicate: () => T | Promise<T>,
    deadlineMs = 10_000,
  ): Promise<T> {
    const deadline = performance.now() + deadlineMs;
    let lastError: unknown;
    while (performance.now() < deadline) {
      this.options.signal?.throwIfAborted();
      try {
        const result = await predicate();
        const observed = Boolean(result);
        if (observed) {
          return result;
        }
      } catch (error) {
        lastError = error;
      }
      await this.pty.pump(80);
    }

    let diagnostics: string;
    try {
      diagnostics = await this.diagnostics();
    } catch (error) {
      diagnostics = `Could not collect Zellij startup diagnostics: ${String(error)}`;
    }
    throw new Error(
      `Timed out: ${description}\n${diagnostics}\nTerminal output:\n${this.output.toString().slice(-4000)}`,
      { cause: lastError },
    );
  }

  private async diagnostics(): Promise<string> {
    const pid = this.pty.process.pid;
    const exitCode = this.pty.process.exitCode;
    const output = [
      `Client process ${String(pid)}: ${exitCode === null ? "still running" : `exited with code ${String(exitCode)}`}`,
    ];
    const artifactRoot = process.env["ZELLIJ_TEST_ARTIFACTS"];
    const directory =
      artifactRoot === undefined
        ? undefined
        : await mkdir(artifactRoot, { recursive: true }).then(() =>
            mkdtemp(join(artifactRoot, "startup-")),
          );
    if (directory !== undefined) {
      await writeFile(join(directory, "terminal-output.bin"), this.output);
      await writeFile(
        join(directory, "context.json"),
        JSON.stringify({
          session: this.name,
          client_pid: pid,
          executable: this.binary,
          captured_at: Date.now() / 1000,
        }),
      );
      output.push(`Failure artifacts: ${directory}`);
    }

    const socketDirectory = this.env["ZELLIJ_SOCKET_DIR"];
    try {
      const { stdout } = await execute("ps", ["-axo", "pid=,ppid=,stat=,command="], {
        timeout: 5000,
      });
      const rows = stdout.split("\n").flatMap((line) => {
        const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/u.exec(line);
        const processId = match?.[1];
        const parent = match?.[2];
        const command = match?.[4];

        return processId === undefined || parent === undefined || command === undefined
          ? []
          : [{ processId, parent, command, line: line.trim() }];
      });
      const selected = new Set([
        String(pid),
        ...rows
          .filter((row) => socketDirectory !== undefined && row.command.includes(socketDirectory))
          .map((row) => row.processId),
      ]);
      let previousSize: number;
      do {
        previousSize = selected.size;
        for (const row of rows) {
          if (selected.has(row.parent)) {
            selected.add(row.processId);
          }
        }
      } while (selected.size > previousSize);
      const related = rows.filter((row) => selected.has(row.processId));
      const snapshot = [
        "Process snapshot (PID PPID STAT COMMAND):",
        ...related.map((row) => row.line),
      ].join("\n");
      output.push(snapshot);
      if (directory !== undefined) {
        await writeFile(join(directory, "processes.txt"), `${snapshot}\n`);
        if (process.platform === "darwin" && Bun.which("sample") !== null) {
          for (const row of related.filter(
            (item) => item.processId === String(pid) || item.command.includes("--server "),
          )) {
            const sample = join(directory, `process-${row.processId}.sample`);
            await execute("sample", [row.processId, "1", "1", "-file", sample], {
              timeout: 5000,
            }).catch((error: unknown) => {
              output.push(`Could not sample process ${row.processId}: ${String(error)}`);
            });
          }
        }
      }
    } catch (error) {
      output.push(`Could not inspect test processes: ${String(error)}`);
    }
    try {
      const log = join(
        this.env["TMPDIR"] ?? "/tmp",
        `zellij-${String(process.getuid?.() ?? "")}`,
        "zellij-log",
        "zellij.log",
      );
      if (directory !== undefined) {
        await copyFile(log, join(directory, "zellij.log"));
      }

      output.push(`Zellij log:\n${(await readFile(log, "utf8")).slice(-16000)}`);
    } catch (error) {
      output.push(`Could not read isolated Zellij log: ${String(error)}`);
    }
    if (directory !== undefined) {
      const roots = [
        this.env["XDG_CACHE_HOME"],
        join(this.env["HOME"] ?? "/tmp", "Library", "Caches"),
      ];
      const pattern = new Bun.Glob(
        `*/contract_version_*/session_info/${this.name}/session-metadata.kdl`,
      );
      let count = 0;
      for (const root of roots) {
        if (root === undefined) {
          continue;
        }

        try {
          for await (const metadata of pattern.scan({ cwd: root, absolute: true })) {
            await copyFile(metadata, join(directory, `session-metadata-${String(count)}.kdl`));
            count += 1;
          }
        } catch (error) {
          output.push(`Could not preserve session metadata from ${root}: ${String(error)}`);
        }
      }
      await writeFile(join(directory, "diagnostics.txt"), `${output.join("\n")}\n`);
    }

    return output.join("\n");
  }

  private async sessionAbsent(): Promise<boolean> {
    try {
      const { stdout } = await execute(this.binary, ["list-sessions", "--no-formatting"], {
        env: this.env,
        timeout: 5000,
      });

      return !stdout.split(/\r?\n/u).some((line) => {
        const status = line.trim();

        return (
          (status === this.name || status.startsWith(`${this.name} `)) &&
          !status.endsWith("(EXITED - attach to resurrect)")
        );
      });
    } catch (error) {
      const failure = processFailure(error);
      if (
        failure.code === 1 &&
        [failure.stdout?.trim(), failure.stderr?.trim()].includes(
          "No active zellij sessions found.",
        )
      ) {
        return true;
      }

      throw error;
    }
  }

  async terminate(): Promise<void> {
    if (this.options.attachOnly === true) {
      await this.pty.close();
      return;
    }

    const failures: unknown[] = [];
    try {
      await execute(this.binary, ["kill-session", this.name], { env: this.env, timeout: 10_000 });
    } catch (error) {
      failures.push(error);
    }
    let ptyClosed = false;
    try {
      await this.pty.close();
      ptyClosed = true;
    } catch (error) {
      failures.push(error);
    }
    try {
      for (let count = 0; count < 10; count += 1) {
        if (await this.sessionAbsent()) {
          if (ptyClosed) {
            return;
          }

          break;
        }

        await Bun.sleep(100);
      }
    } catch (error) {
      failures.push(error);
    }
    throw new AggregateError(
      failures,
      `Could not confirm cleanup of isolated Zellij session ${this.name}`,
    );
  }
}
