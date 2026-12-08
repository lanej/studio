import { fileURLToPath } from "node:url";

const result = await Bun.build({
  entrypoints: ["../cli.ts", "../runtime/host-extension.ts", "../runtime/interactive-host.ts", "./studio-package-use.ts"].map(
    (entry) => fileURLToPath(new URL(entry, import.meta.url)),
  ),
  target: "bun",
  packages: "external",
});
if (!result.success) throw new AggregateError(result.logs, "Producer source validation failed.");
