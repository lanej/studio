import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { ZellijPty } from "./zellij-pty.ts";

const paneSchema = z.looseObject({
  id: z.number().int(),
  tab_id: z.number().int(),
  is_focused: z.boolean(),
  is_floating: z.boolean(),
  pane_x: z.number().int(),
  pane_y: z.number().int(),
  pane_columns: z.number().int(),
  pane_rows: z.number().int(),
  pane_content_x: z.number().int(),
  pane_content_y: z.number().int(),
  pane_content_columns: z.number().int(),
  pane_content_rows: z.number().int(),
  is_plugin: z.boolean(),
  is_suppressed: z.boolean(),
  exited: z.boolean(),
});

export type Pane = z.infer<typeof paneSchema>;

const reply = z.union([z.object({ output: z.string() }), z.object({ error: z.string() })]);

type Action =
  | { action: "panes" }
  | { action: "capture"; pane: number; full: boolean; ansi: boolean }
  | { action: "focus"; pane: number }
  | { action: "launch"; tab: number; name: string; cwd: string; args: string[] }
  | { action: "text"; pane: number; text: string }
  | { action: "keys"; pane: number; bytes: number[] };

interface Pending {
  resolve: (output: string) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class ZellijTerminal {
  private readonly client;
  private readonly lines;
  private readonly exited: Promise<void>;
  private pending: Pending | undefined;
  private failure: Error | undefined;

  constructor(
    readonly pty: ZellijPty,
    root: string,
    env: NodeJS.ProcessEnv,
  ) {
    this.client = spawn(
      process.execPath,
      ["--no-env-file", "--config=resources/bunfig.toml", "acceptance/zellij-control.ts", pty.name],
      { cwd: root, env, stdio: ["pipe", "pipe", "inherit"] },
    );
    this.lines = createInterface({ input: this.client.stdout });
    this.lines.on("line", (line) => {
      const pending = this.pending;
      if (pending === undefined) {
        return;
      }

      clearTimeout(pending.timer);
      this.pending = undefined;
      try {
        const result = reply.parse(JSON.parse(line));
        if ("error" in result) {
          throw new Error(result.error);
        }

        pending.resolve(result.output);
      } catch (error) {
        pending.reject(error);
      }
    });
    this.client.on("error", (error) => {
      this.fail(error);
    });
    this.client.stdin.on("error", (error) => {
      this.fail(error);
    });
    this.exited = new Promise<void>((resolve) => {
      this.client.once("close", (code, signal) => {
        this.fail(
          new Error(`Zellij socket client exited (${String(code ?? signal ?? "unknown status")})`),
        );
        resolve();
      });
    });
  }

  private fail(error: Error): void {
    this.failure ??= error;
    if (this.pending === undefined) {
      return;
    }

    clearTimeout(this.pending.timer);
    this.pending.reject(this.failure);
    this.pending = undefined;
  }

  async request(action: Action): Promise<string> {
    if (this.failure !== undefined) {
      throw this.failure;
    }

    if (this.pending !== undefined) {
      throw new Error("Concurrent Zellij fixture requests are unsupported");
    }

    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error(`Zellij socket client timed out during ${action.action}`));
      }, 7000);
      this.pending = { resolve, reject, timer };
      this.client.stdin.write(`${JSON.stringify(action)}\n`);
    });
  }

  async paneListing(): Promise<Pane[]> {
    return z.array(paneSchema).parse(JSON.parse(await this.request({ action: "panes" })));
  }

  async terminals(): Promise<Pane[]> {
    return (await this.paneListing()).filter((pane) => !pane.is_plugin && !pane.is_suppressed);
  }

  async capture(pane: number, options: { full?: boolean; ansi?: boolean } = {}): Promise<string> {
    return await this.request({
      action: "capture",
      pane,
      full: options.full ?? false,
      ansi: options.ansi ?? false,
    });
  }

  async send(pane: number, text: string): Promise<void> {
    await this.request({ action: "text", pane, text });
  }

  async keys(pane: number, ...bytes: number[]): Promise<void> {
    await this.request({ action: "keys", pane, bytes });
  }

  async focus(pane: number): Promise<void> {
    await this.request({ action: "focus", pane });
  }

  async until<T>(
    description: string,
    predicate: () => T | Promise<T>,
    deadlineMs?: number,
  ): Promise<T> {
    return await this.pty.until(description, predicate, deadlineMs);
  }

  async close(): Promise<void> {
    this.client.stdin.end();
    try {
      if (!(await this.waitForExit())) {
        this.client.kill("SIGKILL");
        if (!(await this.waitForExit())) {
          throw new Error("Zellij socket client did not exit after SIGKILL");
        }
      }
    } finally {
      this.lines.close();
      await this.pty.terminate();
    }
  }

  private async waitForExit(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.exited.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => {
            resolve(false);
          }, 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
