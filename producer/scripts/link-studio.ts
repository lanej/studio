import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const indie = join(root, "../indie");
const studio = realpathSync(
  process.argv[2] ?? (existsSync(join(indie, "package.json")) ? indie : join(homedir(), ".local/lib/studio")),
);
const manifest: unknown = JSON.parse(readFileSync(join(studio, "package.json"), "utf8"));
if (
  typeof manifest !== "object" ||
  manifest === null ||
  !("name" in manifest) ||
  manifest.name !== "@lanej/studio" ||
  !("version" in manifest) ||
  manifest.version !== "0.1.1"
)
  throw new Error("Producer requires a prepared Studio 0.1.1 package or checkout.");

const dependencies = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "@lanej/pi-components",
  "bun-types",
  "commander",
  "typebox",
  "zod",
];
const links = [
  { name: "@lanej/studio", target: studio },
  ...dependencies.map((name) => ({
    name,
    target: realpathSync(join(studio, "node_modules", name)),
  })),
];

for (const { name, target } of links) {
  const path = join(root, "node_modules", name);
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && (!existing.isSymbolicLink() || realpathSync(path) !== target))
    throw new Error(
      `Preserving existing dependency ${path}. Use a fresh Producer checkout to bind a different Studio package.`,
    );
}
for (const { name, target } of links) {
  const path = join(root, "node_modules", name);
  if (lstatSync(path, { throwIfNoEntry: false })) continue;
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, "dir");
}
console.log(`Producer uses Studio at ${studio}`);
