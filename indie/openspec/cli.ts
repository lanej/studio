import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

export interface OpenSpecBinding {
  project: string;
  change?: string | undefined;
}

export interface NativeTask {
  id: string;
  description: string;
  done: boolean;
  sourcePath?: string | undefined;
  line?: number | undefined;
}

export interface NativeApply {
  changeName: string;
  changeDir: string;
  contextFiles: Record<string, string[]>;
  progress: { total: number; complete: number; remaining: number };
  tasks: NativeTask[];
  state: "blocked" | "ready" | "all_done";
  instruction: string;
}

export interface NativeObservation {
  apply: NativeApply;
  tokens: Record<string, string>;
}

type Command = (cwd: string, argv: string[]) => Promise<string>;

const execute = promisify(execFile);
const command: Command = async (cwd, argv) => {
  try {
    const result = await execute("openspec", argv, {
      cwd,
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      encoding: "utf8",
      env: { ...process.env, OPENSPEC_TELEMETRY: "0", OPENSPEC_NO_ANIMATION: "1" },
    });
    return result.stdout;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "stdout" in error &&
      typeof error.stdout === "string" &&
      error.stdout.trim() !== ""
    ) {
      throw new Error(error.stdout.trim(), { cause: error });
    }

    throw new Error("OpenSpec could not run. Install a compatible openspec CLI on PATH.", {
      cause: error,
    });
  }
};

const objectSchema = z.record(z.string(), z.unknown());

function object(value: unknown): Record<string, unknown> {
  const parsed = objectSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error("Invalid OpenSpec JSON response", { cause: parsed.error });
  }

  return parsed.data;
}

function string(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Invalid OpenSpec string");
  }

  return value;
}

function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("Invalid OpenSpec count");
  }

  return value;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error("Invalid OpenSpec array");
  }

  return value;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function inside(root: string, path: string): string {
  if (!isAbsolute(path)) {
    throw new Error("Expected an absolute OpenSpec path");
  }

  const actual = realpathSync(path);
  const rel = relative(root, actual);
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel) || actual !== resolve(path)) {
    throw new Error("OpenSpec artifact is outside its selected root or is a link");
  }

  return actual;
}

function file(root: string, path: string): string {
  const actual = inside(root, path);
  const stat = lstatSync(actual);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) {
    throw new Error("Expected a regular OpenSpec artifact under 1 MiB without links");
  }

  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(actual));
}

function selectedChange(binding: OpenSpecBinding): string {
  if (binding.change === undefined || !/^[a-z0-9][a-z0-9-]*$/u.test(binding.change)) {
    throw new Error("Select a native OpenSpec change");
  }

  return binding.change;
}

async function request(
  binding: OpenSpecBinding,
  args: string[],
  run: Command,
): Promise<Record<string, unknown>> {
  const project = realpathSync(binding.project);
  const data = object(JSON.parse(await run(project, [...args, "--json"])));
  const root = object(data["root"]);
  // Never silently adopt a global/default/declared store or an ancestor project.
  if (
    realpathSync(string(root["path"])) !== project ||
    root["store_id"] !== undefined ||
    (root["source"] !== "nearest" && root["source"] !== "implicit")
  ) {
    throw new Error(
      "OpenSpec resolved a different root. Select a repository-local OpenSpec project.",
    );
  }

  return data;
}

export async function listChanges(binding: OpenSpecBinding, run = command): Promise<string[]> {
  const data = await request(binding, ["list"], run);

  return array(data["changes"]).flatMap((entry) => {
    const item = object(entry);
    return item["nested"] === undefined ? [string(item["name"])] : [];
  });
}

async function applyResponse(binding: OpenSpecBinding, run: Command) {
  const change = selectedChange(binding);
  const data = await request(binding, ["instructions", "apply", "--change", change], run);
  if (data["changeName"] !== change) {
    throw new Error("OpenSpec returned a different change");
  }

  if (
    data["unavailableTrackingFiles"] !== undefined &&
    array(data["unavailableTrackingFiles"]).length > 0
  ) {
    throw new Error("OpenSpec could not read every tracked task file");
  }

  const changeDir = inside(realpathSync(binding.project), string(data["changeDir"]));
  return { data, change, changeDir };
}

function artifactPaths(data: Record<string, unknown>, changeDir: string): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(object(data["contextFiles"])).map(([key, paths]): [string, string[]] => [
      key,
      array(paths).map((path) => inside(changeDir, string(path))),
    ]),
  );
}

const refinementArtifact = z.object({ kind: z.string(), path: z.string(), digest: z.string() });
export const nativeBaselineType = "openspec:refinement-baseline";
export const refinementBaseline = z.object({
  discovery: z.string(),
  artifacts: z.array(refinementArtifact),
});

export type RefinementBaseline = z.infer<typeof refinementBaseline>;

export function matchesRefinementArtifact(project: string, path: string, digest: string): boolean {
  try {
    return hash(file(project, resolve(project, path))) === digest;
  } catch {
    return false;
  }
}

export async function observeRefinement(binding: OpenSpecBinding, run = command) {
  const { data, changeDir } = await applyResponse(binding, run);
  const project = realpathSync(binding.project);
  const artifacts = Object.entries(artifactPaths(data, changeDir)).flatMap(([kind, paths]) =>
    paths.map((path) => ({
      kind,
      path: relative(project, path),
      digest: hash(file(changeDir, path)),
    })),
  );
  for (const [root, path] of [
    [changeDir, join(changeDir, ".openspec.yaml")],
    [project, join(project, "openspec", "config.yaml")],
  ] as const) {
    if (existsSync(path)) {
      artifacts.push({
        kind: "configuration",
        path: relative(project, path),
        digest: hash(file(root, path)),
      });
    }
  }
  artifacts.sort((a, b) => a.path.localeCompare(b.path));

  return {
    directory: relative(project, changeDir),
    revision: hash(JSON.stringify(artifacts)),
    artifacts,
  };
}

export function describeRefinement(
  observation: Awaited<ReturnType<typeof observeRefinement>>,
  prior?: RefinementBaseline,
): string {
  const paths = observation.artifacts.map(({ kind, path }) => ({ kind, path }));
  const changed = observation.artifacts
    .filter(
      (artifact) =>
        prior?.artifacts.some(
          ({ path, kind, digest }) =>
            path === artifact.path && kind === artifact.kind && digest === artifact.digest,
        ) !== true,
    )
    .map(({ path }) => path);
  const removed =
    prior?.artifacts
      .filter(({ path }) => !observation.artifacts.some((artifact) => artifact.path === path))
      .map(({ path }) => path) ?? [];
  const status = [
    `OpenSpec artifact index: ${JSON.stringify({ directory: observation.directory, revision: observation.revision, paths })}`,
  ];
  if (prior === undefined) {
    status.push(
      "No prior artifact baseline on this branch. Read the relevant current sections before reusing earlier text.",
    );
  } else if (changed.length > 0 || removed.length > 0) {
    status.push(
      `OpenSpec artifact changes since last observation: ${JSON.stringify({ changed, removed })}`,
    );
    status.push(
      "Re-read affected sections and check the linked proposal, design, requirements, or tasks for inconsistencies before editing.",
    );
  }

  return status.join("\n");
}

// The CLI parses the documents. The host only checks the response fields it uses.
export async function readOpenSpec(
  binding: OpenSpecBinding,
  run = command,
): Promise<NativeObservation> {
  const { data, change, changeDir } = await applyResponse(binding, run);
  const state = data["state"];
  if (state !== "blocked" && state !== "ready" && state !== "all_done") {
    throw new Error("Unknown OpenSpec apply state");
  }

  const counts = object(data["progress"]);
  const progress = {
    total: integer(counts["total"]),
    complete: integer(counts["complete"]),
    remaining: integer(counts["remaining"]),
  };
  const tasks = array(data["tasks"]).map((entry): NativeTask => {
    const task = object(entry);
    if (!/^[1-9]\d*$/u.test(string(task["id"]))) {
      throw new Error("Invalid native task identity");
    }

    if (typeof task["done"] !== "boolean") {
      throw new Error("Invalid OpenSpec checkbox state");
    }

    return {
      id: string(task["id"]),
      description: string(task["description"]),
      done: task["done"],
      sourcePath: task["sourcePath"] === undefined ? undefined : string(task["sourcePath"]),
      line: task["line"] === undefined ? undefined : integer(task["line"]),
    };
  });
  if (
    new Set(tasks.map((task) => task.id)).size !== tasks.length ||
    progress.total !== tasks.length ||
    progress.complete !== tasks.filter((task) => task.done).length ||
    progress.remaining !== progress.total - progress.complete
  ) {
    throw new Error("OpenSpec task rows and counts disagree; inspect the native task file");
  }

  const contextFiles = artifactPaths(data, changeDir);
  const tokens: Record<string, string> = {};
  for (const task of tasks) {
    if (task.sourcePath === undefined || task.line === undefined || task.line === 0) {
      continue;
    }

    tokens[task.id] = hash(JSON.stringify([task, file(changeDir, task.sourcePath)]));
  }
  const apply: NativeApply = {
    changeName: change,
    changeDir,
    contextFiles,
    progress,
    tasks,
    state,
    instruction: string(data["instruction"]),
  };
  return { apply, tokens };
}

// Only locate a marker on the exact line supplied by the native CLI; never scan
// the document for tasks or interpret numbering/dependencies.
function marker(text: string, task: NativeTask, next: string): string {
  if (task.line === undefined || task.line === 0) {
    throw new Error("Native task has no source location; edit the artifact directly");
  }

  const lines = text.split("\n");
  const index = task.line - 1;
  const line = lines[index];
  if (line === undefined) {
    throw new Error("Native task location changed");
  }

  const match = /^(\s*(?:[-*+]|\d+[.)])\s*\[)([ xX])(\])/u.exec(line);
  const [, start, checkbox, end] = match ?? [];
  if (
    match === null ||
    start === undefined ||
    end === undefined ||
    (checkbox?.toLowerCase() === "x") !== task.done
  ) {
    throw new Error(
      "Native checkbox changed or uses a nonstandard marker; edit the artifact directly",
    );
  }

  lines[index] = start + next + end + line.slice(match[0].length);
  return lines.join("\n");
}

export async function toggleOpenSpecTask(
  binding: OpenSpecBinding,
  id: string,
  token: string,
  run = command,
): Promise<void> {
  const observed = await readOpenSpec(binding, run);
  const task = observed.apply.tasks.find((item) => item.id === id);
  if (task?.sourcePath === undefined || task.sourcePath === "" || observed.tokens[id] !== token) {
    throw new Error("Task changed; reopen the current plan");
  }

  const path = inside(observed.apply.changeDir, task.sourcePath);
  const previous = file(observed.apply.changeDir, path);
  if (hash(JSON.stringify([task, previous])) !== token) {
    throw new Error("Task file changed; reopen the current plan");
  }

  const updated = marker(previous, task, task.done ? " " : "x");
  const temporary = path + ".studio-" + randomUUID();
  try {
    writeFileSync(temporary, updated, { flag: "wx", mode: lstatSync(path).mode & 0o777 });
    if (file(observed.apply.changeDir, path) !== previous) {
      throw new Error("Task file changed; reopen the current plan");
    }

    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export async function inspectOpenSpec(binding: OpenSpecBinding, run = command): Promise<string> {
  const { apply } = await readOpenSpec(binding, run);

  return Object.values(apply.contextFiles)
    .flat()
    .map((path) => relative(apply.changeDir, path) + "\n\n" + file(apply.changeDir, path))
    .join("\n\n---\n\n");
}

async function approvalSnapshot(
  binding: OpenSpecBinding,
  run: Command,
): Promise<{ digest: string; text: string }> {
  const change = selectedChange(binding);
  const { apply } = await readOpenSpec(binding, run);
  if (apply.state === "blocked" || apply.progress.total === 0) {
    throw new Error("OpenSpec has no executable task checklist");
  }

  const metadata = join(apply.changeDir, ".openspec.yaml");
  const paths = [
    ...new Set([
      ...Object.values(apply.contextFiles).flat(),
      ...(existsSync(metadata) ? [metadata] : []),
    ]),
  ].sort();
  if (
    apply.tasks.some(
      (task) =>
        task.sourcePath === undefined ||
        task.sourcePath === "" ||
        !paths.includes(task.sourcePath) ||
        task.line === undefined ||
        task.line === 0,
    )
  ) {
    throw new Error("Cannot bind approval to every native task location");
  }

  const entries = paths.map((path) => {
    const text = file(apply.changeDir, path);
    let substantive = text;
    for (const task of apply.tasks.filter((item) => item.sourcePath === path)) {
      substantive = marker(substantive, task, " ");
    }
    return { path: relative(apply.changeDir, path), text, substantive };
  });
  const config = join(binding.project, "openspec", "config.yaml");
  const context = existsSync(config) ? file(binding.project, config) : "";
  const digest = hash(
    JSON.stringify([
      binding.project,
      change,
      context,
      entries.map(({ path, substantive }) => [path, substantive]),
    ]),
  );
  const text = entries.map(({ path, text }) => path + "\n\n" + text).join("\n\n---\n\n");

  return {
    digest,
    text: context === "" ? text : `${text}\n\n---\n\nopenspec/config.yaml\n\n${context}`,
  };
}

export async function reviewOpenSpec(
  binding: OpenSpecBinding,
  run = command,
): Promise<{ digest: string; text: string }> {
  const change = selectedChange(binding);
  const before = await approvalSnapshot(binding, run);
  const status = await request(binding, ["status", "--change", change], run);
  if (status["changeName"] !== change || status["isPlanningComplete"] !== true) {
    throw new Error("OpenSpec planning is incomplete");
  }

  const validation = await request(
    binding,
    ["validate", change, "--type", "change", "--strict", "--no-interactive"],
    run,
  );
  const reports = array(validation["items"]).map(object);
  const report = reports[0];
  if (
    reports.length !== 1 ||
    report === undefined ||
    report["id"] !== change ||
    report["valid"] !== true
  ) {
    throw new Error("Native OpenSpec validation did not accept this change");
  }

  const after = await approvalSnapshot(binding, run);
  if (before.digest !== after.digest) {
    throw new Error("OpenSpec artifacts changed during validation");
  }

  return after;
}
