import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const [tag, directory] = process.argv.slice(2);
if (!tag || !/^studio-v[0-9]+\.[0-9]+\.[0-9]+$/u.test(tag) || !directory) {
  throw new Error("Usage: bun scripts/release-collection.mjs studio-vMAJOR.MINOR.PATCH OUTPUT");
}
const commit = git("rev-parse", "--verify", "HEAD");
if (git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`) !== commit) {
  throw new Error(`${tag} must identify the checked-out commit`);
}
const output = resolve(directory);
mkdirSync(output, { recursive: true });
const artifact = `${tag}.tar.gz`;
const archive = join(output, artifact);
git("archive", "--format=tar.gz", `--prefix=${tag}/`, `--output=${archive}`, commit);
const checksum = createHash("sha256");
for await (const chunk of createReadStream(archive)) checksum.update(chunk);
const version = (component) => JSON.parse(git("show", `${commit}:${component}/package.json`)).version;
const components = Object.fromEntries(["indie", "producer", "publisher", "copydesk"].map((component) => [
  component, { version: version(component), artifact },
]));
components.stagehand = { version: git("show", `${commit}:stagehand/VERSION`), artifact };
const manifest = { tag, commit, components, artifacts: [{ name: artifact, sha256: checksum.digest("hex") }] };
writeFileSync(join(output, "studio-release.json"), JSON.stringify(manifest, null, 2) + "\n");
