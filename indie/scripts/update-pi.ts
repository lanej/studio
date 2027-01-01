import { appendFile, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const packages = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
] as const;
const versionReferences = [
  "EXTRACTION.md",
  "README.md",
  "acceptance/pi-resources.ts",
  "docs/guide.md",
  "source-files.json",
];

async function readObject(path: string): Promise<Record<string, unknown>> {
  return objectRecord(JSON.parse(await readFile(path, "utf8")), path);
}

function objectRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected a JSON object for ${label}`);
  }

  const entries: [string, unknown][] = Object.entries(value);
  return Object.fromEntries(entries);
}

function stableVersion(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.test(value)
  ) {
    throw new Error(`Expected a stable Pi version, got ${JSON.stringify(value)}`);
  }

  return value;
}

export async function selectPiUpdate(
  root: string,
  registryMetadata: string,
  output: string,
): Promise<void> {
  const manifest = await readObject(join(root, "package.json"));
  const dependencies = objectRecord(manifest["devDependencies"], "devDependencies");
  const current = stableVersion(dependencies["@earendil-works/pi-coding-agent"]);
  const latest = stableVersion((await readObject(registryMetadata))["version"]);
  if (Bun.semver.order(latest, current) > 0) {
    await appendFile(output, `current=${current}\nlatest=${latest}\n`);
  }

  console.log(`Studio pins Pi ${current}. npm latest is Pi ${latest}.`);
}

export async function preparePiUpdate(
  root: string,
  currentInput: string,
  latestInput: string,
): Promise<void> {
  const current = stableVersion(currentInput);
  const latest = stableVersion(latestInput);
  if (Bun.semver.order(latest, current) <= 0) {
    throw new Error(`Expected Pi ${latest} to be newer than ${current}`);
  }

  const manifestPath = join(root, "package.json");
  const manifest = await readObject(manifestPath);
  const dependencies = objectRecord(manifest["devDependencies"], "devDependencies");
  const patchesByPin = new Map(
    Object.entries(objectRecord(manifest["patchedDependencies"], "patchedDependencies")),
  );
  for (const name of packages) {
    if (dependencies[name] !== current) {
      throw new Error(`Expected ${name} to share the Pi ${current} pin`);
    }

    dependencies[name] = latest;
  }
  const patches = packages.slice(1).map((name) => {
    const oldPin = `${name}@${current}`;
    const newPin = `${name}@${latest}`;
    const path = patchesByPin.get(oldPin);
    if (typeof path !== "string" || path === "") {
      throw new Error(`Missing patch path for ${oldPin}`);
    }

    const target = join(dirname(path), basename(path).replaceAll(current, latest));
    return { oldPin, newPin, path, target };
  });
  const version = new RegExp(
    `(?<![0-9.])${current.replaceAll(".", "\\.")}(?![0-9]|\\.[0-9])`,
    "gu",
  );
  const references = await Promise.all(
    versionReferences.map(async (name) => {
      const path = join(root, name);
      return { path, contents: (await readFile(path, "utf8")).replaceAll(version, latest) };
    }),
  );
  for (const patch of patches) {
    if (patch.target !== patch.path) {
      await rename(join(root, patch.path), join(root, patch.target));
    }

    patchesByPin.delete(patch.oldPin);
    patchesByPin.set(patch.newPin, patch.target);
  }
  await writeFile(
    manifestPath,
    `${JSON.stringify({ ...manifest, devDependencies: dependencies, patchedDependencies: Object.fromEntries(patchesByPin) }, null, 2)}\n`,
  );
  await Promise.all(references.map(({ path, contents }) => writeFile(path, contents)));
}

if (import.meta.main) {
  const [command, first, second, ...rest] = process.argv.slice(2);
  if (first === undefined || second === undefined || rest.length > 0) {
    throw new Error(
      "Usage: bun scripts/update-pi.ts select REGISTRY_JSON GITHUB_OUTPUT | prepare CURRENT LATEST",
    );
  }

  if (command === "select") {
    await selectPiUpdate(process.cwd(), first, second);
  } else if (command === "prepare") {
    await preparePiUpdate(process.cwd(), first, second);
  } else {
    throw new Error(`Unknown Pi update command: ${String(command)}`);
  }
}
