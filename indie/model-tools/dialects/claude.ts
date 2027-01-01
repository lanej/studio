import { createGrepToolDefinition, defineTool } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Assert, Check } from "typebox/value";
import { z } from "zod";
import { editReason, requireEditReason } from "../../code-intelligence/edit-tool.ts";
import { readFile, replaceText, runShell, searchFiles, writeFile } from "../operations.ts";
import {
  piShellArguments,
  shellCallOutputMode,
  shellOutputMode,
  type ShellRequest,
} from "../shell.ts";

export function claudeShellRequest(command: string, timeout?: number): ShellRequest {
  return { command, timeoutMs: Math.min(timeout ?? 120_000, 600_000) };
}

const filePath = Type.String({
  minLength: 1,
  description: "Path to the file, preferably absolute.",
});

const truncation = z.object({
  truncation: z.object({ outputLines: z.number() }),
});

const grepFields = createGrepToolDefinition(".").parameters.properties;
const contextLines = Type.Optional(
  Type.Integer({ minimum: 0, description: "Surrounding lines in content mode." }),
);
const grepParameters = Type.Object(
  {
    pattern: grepFields.pattern,
    path: grepFields.path,
    glob: grepFields.glob,
    "-i": grepFields.ignoreCase,
    "-n": Type.Optional(
      Type.Boolean({ description: "Show line numbers in content mode (default: true)." }),
    ),
    "-o": Type.Optional(
      Type.Boolean({ description: "Show only the matched text in content mode." }),
    ),
    "-A": Type.Optional(
      Type.Integer({ minimum: 0, description: "Lines after each match in content mode." }),
    ),
    "-B": Type.Optional(
      Type.Integer({ minimum: 0, description: "Lines before each match in content mode." }),
    ),
    "-C": contextLines,
    context: contextLines,
    type: Type.Optional(Type.String({ description: "Ripgrep file type, e.g. js or py." })),
    multiline: Type.Optional(
      Type.Boolean({ description: "Match across lines, including newlines with dot." }),
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, description: "Skip this many output entries." }),
    ),
    head_limit: Type.Optional(
      Type.Integer({
        minimum: 0,
        description: "Maximum output entries (default: 250, 0 removes the row limit).",
      }),
    ),
    output_mode: Type.Optional(
      Type.Union(
        [Type.Literal("files_with_matches"), Type.Literal("content"), Type.Literal("count")],
        {
          description:
            "Return matching files (default), source lines, or occurrence counts per file.",
        },
      ),
    ),
  },
  { additionalProperties: false },
);
const streamedGrep = Type.Partial(grepParameters);

function grepArguments({
  "-C": around,
  context = around,
  "-A": afterContext,
  "-B": beforeContext,
  "-i": ignoreCase,
  "-n": lineNumbers,
  "-o": onlyMatching,
  type: fileType,
  head_limit: headLimit,
  output_mode: outputMode = "files_with_matches",
  ...range
}: Static<typeof streamedGrep>) {
  return {
    ...range,
    outputMode,
    ...(headLimit === undefined ? {} : { headLimit }),
    ...(fileType === undefined ? {} : { fileType }),
    ...(context === undefined ? {} : { context }),
    ...(afterContext === undefined ? {} : { afterContext }),
    ...(beforeContext === undefined ? {} : { beforeContext }),
    ...(ignoreCase === undefined ? {} : { ignoreCase }),
    ...(lineNumbers === undefined ? {} : { lineNumbers }),
    ...(onlyMatching === undefined ? {} : { onlyMatching }),
  };
}

const grep = defineTool({
  name: "Grep",
  label: "Search file contents",
  description:
    "Search file contents by regular expression. Returns matching file paths by default. Choose content for source lines and line numbers, or count for the number of occurrences in each file.",
  promptSnippet: "Search file contents by regular expression",
  promptGuidelines: [
    "Use Grep for text searches in files. Choose output_mode content to inspect matching lines. Use a shell for pipelines or unsupported search options when a shell tool is available.",
  ],
  parameters: grepParameters,
  execute(_id, args, _signal, onUpdate, ctx) {
    if (args["-C"] !== undefined && args.context !== undefined && args["-C"] !== args.context) {
      throw new Error("Use the same number for -C and context, or supply only one.");
    }

    return searchFiles(
      ctx,
      { ...grepArguments(args), pattern: args.pattern, headLimit: args.head_limit ?? 250 },
      onUpdate,
    );
  },
});

const read = defineTool({
  name: "Read",
  label: "Read",
  description:
    "Read numbered lines of a text file or view an image. Use offset and limit to select lines. Omit the line-number prefix when editing.",
  parameters: Type.Object(
    {
      file_path: filePath,
      offset: Type.Optional(
        Type.Integer({ minimum: 0, description: "First line, starting at 1." }),
      ),
      limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines." })),
    },
    { additionalProperties: false },
  ),
  async execute(_id, { file_path, offset, limit }, _signal, _update, ctx) {
    const result = await readFile(ctx, { path: file_path, offset, limit });
    const [first] = result.content;
    if (result.isError || result.content.length !== 1 || first?.type !== "text") {
      return result;
    }

    if (first.text === "") {
      return {
        ...result,
        content: [
          {
            type: "text",
            text: "The file exists, but this range contains no text.",
          },
        ],
      };
    }

    // The native read may append a pagination notice. Only number source lines.
    const range = truncation.safeParse(result.details);
    const count = range.success ? range.data.truncation.outputLines : limit;
    const start = Math.max(1, offset ?? 1);
    const lines = first.text.split("\n");
    const text = lines
      .map((line, i) =>
        (count !== undefined && i >= count) || (i === lines.length - 1 && line === "")
          ? line
          : `${String(start + i)}\t${line}`,
      )
      .join("\n");

    return {
      ...result,
      content: [{ type: "text", text }],
      structuredContent: text,
    };
  },
});

const write = defineTool({
  name: "Write",
  label: "Write",
  description: "Create or overwrite a text file with the provided content.",
  parameters: Type.Object(
    { file_path: filePath, content: Type.String() },
    { additionalProperties: false },
  ),
  execute(_id, { file_path, content }, _signal, onUpdate, ctx) {
    return writeFile(ctx, file_path, content, onUpdate);
  },
});

const editParameters = Type.Object(
  {
    file_path: filePath,
    old_string: Type.String({ minLength: 1 }),
    new_string: Type.String(),
    reason: editReason,
    replace_all: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const edit = defineTool({
  name: "Edit",
  label: "Edit",
  description:
    "Replace exact text in a file. old_string must match once unless replace_all is true. Use additional surrounding text to distinguish repeated matches.",
  parameters: editParameters,
  prepareArguments(raw) {
    const args = requireEditReason(raw);
    Assert(editParameters, args);
    return args;
  },
  execute(_id, args, _signal, onUpdate, ctx) {
    return replaceText(
      ctx,
      {
        path: args.file_path,
        oldText: args.old_string,
        newText: args.new_string,
        replaceAll: args.replace_all === true,
        reason: args.reason,
      },
      onUpdate,
    );
  },
});

const bash = defineTool({
  name: "Bash",
  label: "Bash",
  description:
    "Run a foreground shell command in the session working directory. Set timeout in milliseconds. Each call starts a fresh shell.",
  parameters: Type.Object(
    {
      command: Type.String({ minLength: 1 }),
      description: Type.Optional(Type.String({ description: "Short description of the command." })),
      timeout: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: "Foreground timeout in milliseconds (maximum 600000).",
        }),
      ),
      run_in_background: Type.Optional(Type.Literal(false)),
      output_mode: shellOutputMode,
    },
    { additionalProperties: false },
  ),
  execute(_id, { command, timeout, output_mode }, _signal, onUpdate, ctx) {
    const request = claudeShellRequest(command, timeout);

    return runShell(
      ctx,
      { ...request, outputMode: shellCallOutputMode(output_mode, ctx, _id) },
      onUpdate,
    );
  },
});

// Pi can render an in-progress tool call before the model supplies all required fields.
const streamedFile = z
  .looseObject({
    file_path: z.string(),
    old_string: z.string(),
    new_string: z.string(),
    reason: z.string(),
    replace_all: z.boolean(),
  })
  .partial()
  .catch({});
const streamedShell = z.object({ command: z.string(), timeout: z.number() }).partial().catch({});

function fileArguments(raw: unknown) {
  const input = streamedFile.parse(raw);
  return { ...input, path: input.file_path };
}

export const claudeTools = [
  {
    operation: "search",
    tool: grep,
    display: {
      arguments(raw: unknown) {
        return grepArguments(Check(streamedGrep, raw) ? raw : {});
      },
    },
  },
  {
    operation: "read",
    tool: read,
    display: {
      arguments: fileArguments,
      resultText: (text: string) => text.replaceAll(/^\d+\t/gmu, ""),
    },
  },
  { operation: "write", tool: write, display: { arguments: fileArguments } },
  {
    operation: "replace",
    tool: edit,
    display: {
      arguments(raw: unknown) {
        const input = streamedFile.parse(raw);

        // A single-match preview is inaccurate for replace_all. The settled diff covers every replacement.
        return {
          path: input.file_path,
          reason: input.reason,
          ...(input.replace_all === true
            ? {}
            : { oldText: input.old_string, newText: input.new_string }),
        };
      },
    },
  },
  {
    operation: "shell",
    tool: bash,
    display: {
      arguments(raw: unknown, cwd: string) {
        const { command, timeout } = streamedShell.parse(raw);
        const shell = piShellArguments(cwd, claudeShellRequest(command ?? "", timeout));

        return {
          command,
          timeout: timeout === undefined ? undefined : shell.timeout,
        };
      },
    },
  },
] as const;

export const claudeDialect = {
  matches: /^(?:(?:[a-z]{2}|global)\.)?(?:anthropic[./])?claude-/iu,
  tools: claudeTools,
};
