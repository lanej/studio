import { dlopen, FFIType } from "bun:ffi";
import type { Subprocess } from "bun";
import { clearTimeout, setTimeout } from "node:timers";
import { processGroupExists, processGroupHasLiveMembers } from "../process.ts";

const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
  getpgid: { args: [FFIType.i32], returns: FFIType.i32 },
});

interface PtyOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  columns: number;
  rows: number;
  onData?: (data: Uint8Array) => void;
}

export interface PtyCrashReceipt {
  pid: number;
  signal: "SIGKILL";
  signalAcceptedBeforeHangup: true;
  masterClosedBeforeWait: true;
  masterClosed: true;
  exitCode: number;
  groupQuiet: true;
}

const cleanupTimeout = 5_000;

type CleanupMode = "close" | "crash";

type CleanupSignal = "SIGTERM" | "SIGKILL";

interface CleanupEffects {
  pid: number;
  leaderIsLive(): boolean;
  signal(signal: CleanupSignal): void;
  hangup(): void;
  waitForExit(deadline: number): Promise<number | undefined>;
  verifyGroupQuiet(deadline: number): Promise<void>;
}

interface SignalAttempt {
  signal: CleanupSignal;
  accepted: boolean;
  failure?: string;
}

export class OwnedPtyCleanup {
  readonly #signals: SignalAttempt[] = [];
  #settlement: { mode: CleanupMode; promise: Promise<number> } | undefined;
  #masterCloseAttempted = false;
  #masterClosed = false;
  #descriptorFailure: string | undefined;
  #groupQuiet = false;

  constructor(private readonly effects: CleanupEffects) {}

  get receipt() {
    return {
      masterCloseAttempted: this.#masterCloseAttempted,
      masterClosed: this.#masterClosed,
      descriptorFailure: this.#descriptorFailure,
      signalAttempts: this.#signals.map((signal) => ({ ...signal })),
      groupQuiet: this.#groupQuiet,
    };
  }

  #signal(signal: CleanupSignal): void {
    const attempt: SignalAttempt = { signal, accepted: false };
    this.#signals.push(attempt);
    try {
      this.effects.signal(signal);
      attempt.accepted = true;
    } catch (error) {
      attempt.failure = String(error);
      throw error instanceof Error ? error : new Error("Owned PTY signal failed", { cause: error });
    }
  }

  #hangup(): void {
    this.#masterCloseAttempted = true;
    try {
      this.effects.hangup();
      this.#masterClosed = true;
    } catch (cause) {
      this.#descriptorFailure = String(cause);
      throw new Error("Owned PTY hangup failed and cannot be safely repeated", { cause });
    }
  }

  async #settle(mode: CleanupMode): Promise<number> {
    try {
      let deadline = performance.now() + cleanupTimeout;
      if (mode === "crash" || this.effects.leaderIsLive()) {
        this.#signal(mode === "crash" ? "SIGKILL" : "SIGTERM");
      }

      // Darwin can block the killed host while draining the PTY, so close the master before waiting.
      this.#hangup();
      let exitCode = await this.effects.waitForExit(deadline);
      if (exitCode === undefined && mode === "close") {
        this.#signal("SIGKILL");
        deadline = performance.now() + cleanupTimeout;
        exitCode = await this.effects.waitForExit(deadline);
      }

      if (exitCode === undefined) {
        throw new Error(
          `Owned terminal ${String(this.effects.pid)} did not settle after termination`,
        );
      }

      await this.effects.verifyGroupQuiet(deadline);
      this.#groupQuiet = true;
      return exitCode;
    } catch (error) {
      if (!this.#masterCloseAttempted) {
        try {
          this.#hangup();
        } catch (closeError) {
          throw new AggregateError(
            [error, closeError],
            "Owned terminal cleanup and hangup both failed",
          );
        }
      }

      throw error instanceof Error
        ? error
        : new Error("Owned terminal cleanup failed", { cause: error });
    }
  }

  settle(mode: CleanupMode): Promise<number> {
    this.#settlement ??= { mode, promise: this.#settle(mode) };
    if (mode === "crash" && this.#settlement.mode === "close") {
      return Promise.reject(new Error("Cannot crash a terminal whose cleanup already began"));
    }

    return this.#settlement.promise;
  }
}

export class NativePty {
  readonly process: Subprocess;
  readonly #terminal: Bun.Terminal;
  readonly #cleanup: OwnedPtyCleanup;
  #chunks: Buffer[] = [];

  constructor(argv: string[], options: PtyOptions) {
    this.process = Bun.spawn(argv, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
      terminal: {
        cols: options.columns,
        rows: options.rows,
        data: (_terminal, data) => {
          const chunk = Buffer.from(data);
          this.#chunks.push(chunk);
          options.onData?.(chunk);
        },
      },
    });
    const terminal = this.process.terminal;
    if (terminal === undefined) {
      throw new Error("Bun did not attach the requested PTY");
    }

    this.#terminal = terminal;
    this.#cleanup = new OwnedPtyCleanup({
      pid: this.process.pid,
      leaderIsLive: () => this.process.exitCode === null && this.process.signalCode === null,
      signal: (signal) => {
        this.#signal(signal);
      },
      hangup: () => {
        this.#terminal.close();
      },
      waitForExit: (deadline) => this.#waitForExit(deadline),
      verifyGroupQuiet: (deadline) => this.#verifyGroupQuiet(deadline),
    });
  }

  get raw(): Buffer {
    const data = this.#chunks[0];
    if (this.#chunks.length === 1 && data !== undefined) {
      return data;
    }

    const combined = Buffer.concat(this.#chunks);
    this.#chunks = [combined];
    return combined;
  }

  send(data: string | Uint8Array): void {
    this.#terminal.write(typeof data === "string" ? data : new Uint8Array(data));
  }

  resize(columns: number, rows: number): void {
    this.#terminal.resize(columns, rows);
  }

  async pump(milliseconds = 20): Promise<void> {
    await Bun.sleep(milliseconds);
  }

  get cleanupReceipt() {
    return this.#cleanup.receipt;
  }

  #signal(signal: NodeJS.Signals): void {
    const { pid, exitCode, signalCode } = this.process;
    if (exitCode !== null || signalCode !== null || libc.symbols.getpgid(pid) !== pid) {
      throw new Error(
        `Cannot verify the live leader for owned terminal process group ${String(pid)}`,
      );
    }

    process.kill(-pid, signal);
  }

  async #waitForExit(deadline: number): Promise<number | undefined> {
    let cancel: (() => void) | undefined;
    try {
      return await Promise.race([
        this.process.exited,
        new Promise<undefined>((resolve) => {
          const timer = setTimeout(resolve, Math.max(0, deadline - performance.now()));
          cancel = () => {
            clearTimeout(timer);
          };
        }),
      ]);
    } finally {
      cancel?.();
    }
  }

  async #verifyGroupQuiet(deadline: number): Promise<void> {
    for (;;) {
      try {
        if (!processGroupExists(this.process.pid)) {
          return;
        }
      } catch (error) {
        // Darwin can return EPERM for a group that contains only unreaped zombies.
        if (
          process.platform !== "darwin" ||
          !(error instanceof Error) ||
          !("code" in error) ||
          error.code !== "EPERM"
        ) {
          throw error;
        }
      }
      const remaining = deadline - performance.now();
      const observed = Bun.spawnSync(["ps", "-A", "-o", "pgid=,stat="], {
        timeout: Math.max(1, Math.min(2_000, remaining)),
        stdout: "pipe",
        stderr: "pipe",
      });
      if (!observed.success) {
        throw new Error(
          `Could not verify terminal group ${String(this.process.pid)}: ${observed.stderr.toString().trim()}`,
        );
      }

      if (!processGroupHasLiveMembers(this.process.pid, observed.stdout.toString())) {
        return;
      }

      if (performance.now() >= deadline) {
        throw new Error(
          `Owned leader exited but group ${String(this.process.pid)} still has unverified live members; retaining workspace`,
        );
      }

      await this.pump();
    }
  }

  async close(): Promise<void> {
    await this.#cleanup.settle("close");
  }

  async crash(): Promise<PtyCrashReceipt> {
    const exitCode = await this.#cleanup.settle("crash");

    return {
      pid: this.process.pid,
      signal: "SIGKILL",
      signalAcceptedBeforeHangup: true,
      masterClosedBeforeWait: true,
      masterClosed: true,
      exitCode:
        this.process.signalCode === "SIGKILL" || this.process.signalCode === 9 ? -9 : exitCode,
      groupQuiet: true,
    };
  }
}
