import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const indie = join(root, "../indie");
const packagePath = realpathSync(
  process.argv[2] ?? (existsSync(join(indie, "package.json")) ? indie : join(homedir(), ".local/lib/indie")),
);
const manifest: unknown = JSON.parse(readFileSync(join(packagePath, "package.json"), "utf8"));
if (
  typeof manifest !== "object" ||
  manifest === null ||
  !("name" in manifest) ||
  manifest.name !== "@lanej/indie" ||
  !("version" in manifest) ||
  manifest.version !== "0.1.1" ||
  !existsSync(join(packagePath, "integrations", "producer-api.ts")) ||
  !existsSync(join(packagePath, "integrations", "publisher-cli.ts"))
)
  throw new Error("Prepare Indie from the same Studio release as Producer, with the execution API and Publisher client.");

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
  { name: "@lanej/indie", target: packagePath },
  ...dependencies.map((name) => ({
    name,
    target: realpathSync(join(packagePath, "node_modules", name)),
  })),
];

for (const { name, target } of links) {
  const path = join(root, "node_modules", name);
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && (!existing.isSymbolicLink() || realpathSync(path) !== target))
    throw new Error(
      `Preserving existing dependency ${path}. Use a fresh Producer checkout to bind a different Indie package.`,
    );
}
const installation = spawnSync(process.execPath, ["install", "--frozen-lockfile", "--ignore-scripts"], {
  cwd: root,
  stdio: "inherit",
});
if (installation.error) throw installation.error;
if (installation.status !== 0) throw new Error("Unable to prepare Producer's pinned review service dependencies.");

for (const { name, target } of links) {
  const path = join(root, "node_modules", name);
  if (lstatSync(path, { throwIfNoEntry: false })) continue;
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, "dir");
}
console.log(`Producer uses Indie at ${packagePath}`);
