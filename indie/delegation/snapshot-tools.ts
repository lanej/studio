import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { z } from "zod";
import { run } from "../process.ts";
import { textResult } from "./contracts.ts";

export async function snapshotTools(
  cwd: string,
  sha: string,
  execute: (args: string[]) => Promise<string> = (args) => run("git", args, { cwd }),
): Promise<ToolDefinition[]> {
  const output = await execute(["ls-tree", "-rz", sha]);
  const blobs = new Map<string, string>();
  for (const entry of output.split("\0")) {
    const match = /^(100644|100755) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
    if (match?.[2] !== undefined && match[3] !== undefined) {
      blobs.set(match[3], match[2]);
    }
  }
  const file = async (path: string) => {
    const oid = blobs.get(path);
    if (oid === undefined) {
      throw new Error("Choose a regular file from the committed snapshot");
    }

    const size = Number((await execute(["cat-file", "-s", oid])).trim());
    if (!Number.isSafeInteger(size) || size > 256 * 1024) {
      throw new Error("File exceeds the 256 KiB inspection limit");
    }

    const content = await execute(["cat-file", "blob", oid]);
    if (content.includes("\0")) {
      throw new Error("Choose a text file");
    }

    return content;
  };
  const query = Type.Object({
    query: Type.String({ minLength: 1, maxLength: 512 }),
  });
  const pathParam = Type.Object({
    path: Type.String({ minLength: 1, maxLength: 4096 }),
  });

  return [
    {
      name: "ls",
      label: "List files",
      description: "List the first 200 regular files in the committed snapshot.",
      parameters: Type.Object({}),
      execute: () => Promise.resolve(textResult([...blobs.keys()].slice(0, 200).join("\n"))),
    },
    {
      name: "find",
      label: "Find files",
      description: "Find up to 200 paths by literal substring in the committed snapshot.",
      parameters: query,
      execute: (_id, params) => {
        const { query: needle } = queryInput.parse(params);

        return Promise.resolve(
          textResult(
            [...blobs.keys()]
              .filter((path) => path.includes(needle))
              .slice(0, 200)
              .join("\n"),
          ),
        );
      },
    },
    {
      name: "read",
      label: "Read file",
      description: "Read a regular file at an exact path from the committed snapshot.",
      parameters: pathParam,
      execute: async (_id, params) => textResult(await file(pathInput.parse(params).path)),
    },
    {
      name: "grep",
      label: "Search file",
      description:
        "Search a single snapshot file for literal text. Returns up to 80 matching lines.",
      parameters: Type.Object({ ...query.properties, ...pathParam.properties }),
      execute: async (_id, params) => {
        const { path, query: needle } = pathInput.extend(queryInput.shape).parse(params);

        return textResult(
          (await file(path))
            .split("\n")
            .flatMap((line, index) =>
              line.includes(needle) ? [`${String(index + 1)}: ${line.slice(0, 512)}`] : [],
            )
            .slice(0, 80)
            .join("\n"),
        );
      },
    },
  ];
}

const queryInput = z.object({ query: z.string().min(1).max(512) });
const pathInput = z.object({ path: z.string().min(1).max(4096) });
