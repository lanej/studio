import { resolve } from "node:path";
import { Type } from "typebox";

export const shellOutputMode = Type.Optional(
  Type.Union([Type.Literal("pipe"), Type.Literal("terminal")], {
    description:
      "Select the output descriptors for an interactive transcript. Use pipe for machine-readable formats. Nested programmatic calls default to ordinary pipes.",
  }),
);

export function shellCallOutputMode(
  requested: "terminal" | "pipe" | undefined,
  context: { mode: string },
  toolCallId: string,
) {
  // Pi marks nested executeTool calls as <parent>/<number>. Machine callers keep pipe semantics.
  return (
    requested ?? (context.mode === "tui" && !/\/\d+$/u.test(toolCallId) ? "terminal" : undefined)
  );
}

export interface ShellRequest {
  command: string;
  workdir?: string | undefined;
  outputMode?: "terminal" | "pipe" | undefined;
  timeoutMs?: number | undefined;
}

export function quoteShellArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// Pi takes a command in the session directory and an optional timeout in seconds.
export function piShellArguments(
  cwd: string,
  { command, workdir, timeoutMs, outputMode }: ShellRequest,
) {
  return {
    command:
      workdir === undefined
        ? command
        : `cd -- ${quoteShellArgument(resolve(cwd, workdir))} || exit $?\n${command}`,
    ...(outputMode === undefined ? {} : { output_mode: outputMode }),
    ...(timeoutMs === undefined ? {} : { timeout: timeoutMs / 1000 }),
  };
}
