import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep, posix } from "node:path";
import { Check } from "typebox/value";
import { parse as parseYaml } from "yaml";
import {
  EvidenceContractSchema,
  evidenceProgram,
  validateEvidenceProgram,
  type EvidenceContract,
} from "./evidence-definition.js";
import { supportedEvidenceGlob } from "./evidence-paths.js";
import { contractPath, PublicationError, readContract, safePath } from "./contract.js";
import { readEvidenceFile } from "./evidence-producers/files.js";
import { defaultReviewPolicy } from "./review-definition.js";
import {
  parseReviewIntakeContract,
  reviewIntakeMaxBytes,
  reviewIntakePath,
} from "./review-policy.js";
import cookbook from "./evidence-cookbook.json" with { type: "json" };
import {
  isViewruleConfig,
  viewruleConfigName,
  viewruleProject,
  viewruleViewports,
} from "./viewrule-defaults.js";

const kinds = [
  "web-ui",
  "terminal-ui",
  "performance",
  "migration",
  "api-compatibility",
  "infrastructure",
] as const;

type Kind = (typeof kinds)[number];

type IndexedFile = { path: string; oid: string };

type Candidate = { paths: Set<string>; signals: Set<string> };

type WebCandidate = Candidate & { viewports: string[]; config?: string };

type DetectedContract = { contract: EvidenceContract; signals: string[]; omittedSignals: number };

const ignored = [
  "node_modules",
  "vendor",
  "dist",
  "build",
  "generated",
  "fixtures",
  "examples",
  "docs",
  ".git",
];
const uiTests = ["test", "tests", "__tests__"];
const ignoredGlobs = ignored.map((dir) => "!**/" + dir + "/**");
const uiExclusions = [
  ...uiTests.map((dir) => "!**/" + dir + "/**"),
  "!**/*.test.*",
  "!**/*.spec.*",
  "!**/*_test.go",
];
const webLibraries = [
  "react-dom",
  "next",
  "vue",
  "svelte",
  "@sveltejs/kit",
  "@angular/core",
  "preact",
  "solid-js",
];
const terminalLibraries = ["@opentui/core", "@opentui/react", "ink", "blessed", "neo-blessed"];
const codeSuffix = /\.(?:ts|tsx|js|jsx|mjs|cjs|go|rs|py|rb|java|cs|c|cpp|sh)$/u;

function preset(kind: Kind): EvidenceContract {
  const value: unknown = cookbook.find((item) => item.id === kind);
  if (!Check(EvidenceContractSchema, value)) {
    throw new Error("Invalid evidence cookbook preset: " + kind);
  }

  return value;
}

function webPreset(viewports: string[]): EvidenceContract {
  const template = preset("web-ui");
  if ("kind" in template) {
    throw new Error("Expected declarative web evidence preset.");
  }

  return {
    ...template,
    tables: template.tables.map((table) =>
      table.id === "comparison" ? { ...table, coverage: { Viewport: viewports } } : table,
    ),
  };
}

function webId(config: string): string {
  const project = viewruleProject(config);
  const slug =
    project === "."
      ? "root"
      : project
          .toLowerCase()
          .replace(/[^a-z0-9]+/gu, "-")
          .slice(0, 36);
  return "web-ui-" + slug + "-" + createHash("sha256").update(config).digest("hex").slice(0, 12);
}

function git(root: string, args: string[], maxBuffer: number): string {
  return execFileSync("git", args, {
    cwd: root,
    env: {
      ...process.env,
      GIT_NO_LAZY_FETCH: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_OPTIONAL_LOCKS: "0",
    },
    encoding: "utf8",
    timeout: 3000,
    maxBuffer,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function literalPath(path: string): boolean {
  return (
    path.length <= 400 &&
    !path.includes("*") &&
    !path.startsWith("!") &&
    !path.includes("\uFFFD") &&
    supportedEvidenceGlob(path)
  );
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }

  return Object.fromEntries(Object.entries(value));
}

type Manifest = { web: string[]; terminal: string[] };

function dependencies(path: string, source: string): Manifest {
  switch (posix.basename(path)) {
    case "package.json": {
      const value: unknown = JSON.parse(source);
      const manifest = object(value);
      const names = new Set([
        ...Object.keys(object(manifest["dependencies"])),
        ...Object.keys(object(manifest["devDependencies"])),
      ]);
      const terminal = terminalLibraries.filter((name) => names.has(name));
      const web = webLibraries.filter((name) => names.has(name));
      if (terminal.length === 0 && names.has("react") && !names.has("react-native")) {
        web.push("react");
      }

      return { web, terminal };
    }
    case "go.mod": {
      const required: string[] = [];
      let requireBlock = false;
      for (const line of source.split("\n")) {
        const text = line.replace(/\s*\/\/.*$/u, "").trim();
        if (text === ")") {
          requireBlock = false;
        }

        if (/^require\s*\($/u.test(text)) {
          requireBlock = true;
        }

        const match = /^(\S+)\s+v\S+$/u.exec(
          requireBlock ? text : text.replace(/^require\s+/u, ""),
        );
        if ((requireBlock || /^require\s/u.test(text)) && match?.[1] !== undefined) {
          required.push(match[1]);
        }
      }

      return {
        web: [],
        terminal: [
          "github.com/charmbracelet/bubbletea",
          "github.com/charmbracelet/bubbletea/v2",
          "charm.land/bubbletea/v2",
        ].filter((name) => required.includes(name)),
      };
    }
    case "Cargo.toml": {
      const value: unknown = Bun.TOML.parse(source);
      const manifest = object(value);

      return {
        web: [],
        terminal: Object.hasOwn(object(manifest["dependencies"]), "ratatui") ? ["ratatui"] : [],
      };
    }
    default:
      return { web: [], terminal: [] };
  }
}

function scope(path: string, extension: string): string {
  const folder = posix.dirname(path);
  return folder === "." ? path : folder + "/*" + extension;
}

function excluded(path: string, directories: string[]): boolean {
  return path
    .split("/")
    .slice(0, -1)
    .some((part) => directories.includes(part));
}

function matchingDirectory(path: string, names: string[]): string | undefined {
  const parts = path.split("/");
  const index = parts.slice(0, -1).findIndex((part) => names.includes(part));
  if (index < 0) {
    return undefined;
  }

  return parts.slice(0, index + 1).join("/");
}

function manifestPath(
  path: string,
  manifestName: string,
  roots: ReadonlySet<string>,
): string | undefined {
  let directory = posix.dirname(path);
  for (;;) {
    const candidate = directory === "." ? manifestName : directory + "/" + manifestName;
    if (roots.has(candidate)) {
      return candidate;
    }

    if (directory === ".") {
      return undefined;
    }

    directory = posix.dirname(directory);
  }
}

function workflowAxes(files: IndexedFile[], read: (file: IndexedFile) => string | undefined) {
  const axes: { path: string; job: string; axis: string; values: (string | number | boolean)[] }[] =
    [];
  for (const file of files
    .filter(({ path }) => /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(path))
    .slice(0, 16)) {
    const raw = read(file);
    if (raw === undefined) {
      continue;
    }

    try {
      const yaml: unknown = parseYaml(raw, { maxAliasCount: 0 });
      for (const [job, value] of Object.entries(object(object(yaml)["jobs"]))) {
        const matrix = object(object(object(value)["strategy"])["matrix"]);
        for (const [axis, values] of Object.entries(matrix)) {
          if (
            axis === "include" ||
            axis === "exclude" ||
            axis.length > 80 ||
            job.length > 80 ||
            !Array.isArray(values) ||
            values.length === 0 ||
            values.length > 12
          ) {
            continue;
          }

          const scalar = values.flatMap((entry: unknown): (string | number | boolean)[] => {
            if (
              typeof entry === "boolean" ||
              (typeof entry === "number" && Number.isFinite(entry))
            ) {
              return [entry];
            }

            if (typeof entry === "string" && entry.length <= 80 && !entry.includes("$" + "{{")) {
              return [entry];
            }

            return [];
          });
          if (scalar.length === values.length) {
            axes.push({ path: file.path, job, axis, values: scalar });
          }

          if (axes.length === 16) {
            return axes;
          }
        }
      }
    } catch {
      // Invalid or dynamic verification configuration cannot establish a supported matrix.
    }
  }
  return axes;
}

function detect(
  files: IndexedFile[],
  manifestPaths: ReadonlySet<string>,
  viewrulePaths: ReadonlySet<string>,
  read: (file: IndexedFile) => string | undefined,
) {
  const candidates = new Map<Kind, Candidate>();
  const web = new Map<string, WebCandidate>();
  const notes = new Set<string>();
  const viewrule = new Map<string, string[]>();
  const configs = files.filter(({ path }) => isViewruleConfig(path));
  for (const file of configs.slice(0, 16)) {
    const raw = read(file);
    try {
      const observed = raw === undefined ? undefined : viewruleViewports(raw);
      if (observed === undefined) {
        throw new Error("Unsupported config");
      }

      const candidate = webPreset(observed.names);
      if (
        !Check(EvidenceContractSchema, candidate) ||
        validateEvidenceProgram(evidenceProgram(candidate)) !== undefined
      ) {
        throw new Error("Unsupported viewport names");
      }

      viewrule.set(file.path, observed.names);
      if (observed.note !== undefined) {
        notes.add(file.path + ": " + observed.note);
      }
    } catch {
      notes.add(
        "Skipped unreadable, invalid or unsupported Viewrule viewport configuration: " +
          file.path +
          "; web dependency detection retains desktop/mobile fallback.",
      );
    }
  }
  if (configs.length > 16) {
    notes.add("Viewrule configuration scan bounded to the first 16 indexed configs.");
  }

  if (viewrulePaths.size > configs.length) {
    notes.add("Skipped linked or non-regular indexed Viewrule configuration.");
  }

  const addWeb = (path: string, glob: string, signal: string) => {
    const config = manifestPath(path, viewruleConfigName, viewrulePaths);
    const key = config !== undefined && viewrule.has(config) ? config : "";
    const viewports = viewrule.get(key);
    let item = web.get(key);
    if (item === undefined) {
      item = {
        paths: new Set(),
        signals: new Set(),
        viewports: viewports ?? ["desktop", "mobile"],
        ...(config !== undefined && viewports !== undefined ? { config } : {}),
      };
      web.set(key, item);
    }

    item.paths.add(glob);
    item.signals.add(signal);
  };
  const manifests = files.filter(({ path }) =>
    ["package.json", "go.mod", "Cargo.toml"].includes(posix.basename(path)),
  );
  const parsed = new Map<string, Manifest>();
  for (const file of manifests.slice(0, 64)) {
    const raw = read(file);
    if (raw === undefined) {
      notes.add("Skipped unreadable or oversized indexed manifests.");
      continue;
    }

    try {
      parsed.set(file.path, dependencies(file.path, raw));
    } catch {
      notes.add("Skipped malformed indexed manifests.");
    }
  }
  if (manifests.length > 64) {
    notes.add("Manifest scan bounded to the first 64 indexed manifests.");
  }

  const add = (kind: Kind, paths: string[], signal: string) => {
    let item = candidates.get(kind);
    if (item === undefined) {
      item = { paths: new Set(), signals: new Set() };
      candidates.set(kind, item);
    }

    for (const path of paths) {
      item.paths.add(path);
    }
    item.signals.add(signal);
  };
  let kubeReads = 0;
  const verification = files.filter(
    ({ path }) =>
      /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(path) ||
      /(?:^|\/)(?:playwright|vitest|jest|cypress)\.config\.[^/]+$/u.test(path) ||
      isViewruleConfig(path),
  );
  if (verification.length > 0) {
    notes.add(
      "Verification configuration found; adapt the default evidence coverage to supported viewports, themes, platforms and environments. Workflow axes are advisory.",
    );
  }

  for (const file of files) {
    const { path } = file;
    const ext = posix.extname(path);
    const base = posix.basename(path);
    const benchmark = matchingDirectory(path, ["bench", "benches", "benchmark", "benchmarks"]);
    if (codeSuffix.test(path) && benchmark !== undefined) {
      add("performance", [benchmark + "/**/*" + ext], path);
    } else if (
      codeSuffix.test(path) &&
      /(?:\.bench\.[^.]+$|^bench(?:mark)?[-_]|_bench\.[^.]+$)/u.test(base)
    ) {
      const suffix = /\.bench\.[^.]+$/u.exec(base)?.[0];
      add("performance", [suffix === undefined ? path : scope(path, suffix)], path);
    }

    const migration = matchingDirectory(path, ["migrations", "migrate"]);
    if (
      migration !== undefined &&
      (ext === ".sql" || (/^\d/u.test(base) && codeSuffix.test(path)))
    ) {
      add("migration", [migration + "/**/*" + ext], path);
    }

    if (ext === ".proto") {
      add("api-compatibility", [scope(path, ext)], path);
    }

    if (/^(?:openapi|swagger)\.(?:json|ya?ml)$/u.test(base)) {
      add("api-compatibility", [path], path);
    }

    if (ext === ".tf" || path.endsWith(".tf.json")) {
      add("infrastructure", [scope(path, path.endsWith(".tf.json") ? ".tf.json" : ext)], path);
    }

    if (
      /\.ya?ml$/u.test(path) &&
      matchingDirectory(path, ["k8s", "kubernetes"]) !== undefined &&
      kubeReads < 32
    ) {
      kubeReads++;
      const raw = read(file);
      if (raw !== undefined && /^apiVersion:\s*\S/mu.test(raw) && /^kind:\s*\S/mu.test(raw)) {
        add("infrastructure", [scope(path, ext)], path);
      }
    }

    if (
      excluded(path, [...uiTests, ".ui-review"]) ||
      /\.(?:test|spec)\.[^.]+$|_test\.go$/u.test(path)
    ) {
      continue;
    }

    let manifestName = "package.json";
    if (ext === ".go") {
      manifestName = "go.mod";
    }

    if (ext === ".rs") {
      manifestName = "Cargo.toml";
    }

    const owner = manifestPath(path, manifestName, manifestPaths);
    const manifest = owner === undefined ? undefined : parsed.get(owner);
    const relative = owner === undefined ? path : posix.relative(posix.dirname(owner), path);
    const terminalDir = matchingDirectory(relative, ["tui", "terminal"]);
    const sharedDir = matchingDirectory(relative, [
      "ui",
      "dashboard",
      "screens",
      "views",
      "components",
    ]);
    const terminalFile = /^(?:tui|terminal)\.(?:ts|tsx|js|jsx|go|rs)$/u.test(base);
    const terminalCode = /\.(?:ts|tsx|js|jsx|mjs|cjs|go|rs)$/u.test(path);
    const terminalSource =
      terminalCode &&
      (terminalDir !== undefined ||
        terminalFile ||
        ((manifest?.web.length ?? 0) === 0 && sharedDir !== undefined));
    const webSource =
      /\.(?:tsx|jsx|vue|svelte|css|scss|sass|less)$/u.test(path) || /\.component\.ts$/u.test(path);
    const explicitWeb =
      matchingDirectory(relative, ["web", "frontend", "pages", "app", "routes"]) !== undefined;
    if (
      manifest !== undefined &&
      owner !== undefined &&
      manifest.terminal.length > 0 &&
      terminalSource
    ) {
      add(
        "terminal-ui",
        [terminalFile ? path : scope(path, ext)],
        owner + ": " + manifest.terminal.join(", ") + " + " + path,
      );
    } else if (
      manifest !== undefined &&
      owner !== undefined &&
      manifest.web.length > 0 &&
      webSource &&
      terminalDir === undefined &&
      (manifest.terminal.length === 0 || explicitWeb)
    ) {
      const extension = path.endsWith(".component.ts") ? ".component.ts" : ext;
      addWeb(path, scope(path, extension), owner + ": " + manifest.web.join(", ") + " + " + path);
    } else if (
      manifest !== undefined &&
      manifest.web.length > 0 &&
      manifest.terminal.length > 0 &&
      webSource
    ) {
      notes.add(
        "Skipped ambiguous UI paths in packages declaring both web and terminal libraries.",
      );
    } else if (
      (manifest?.terminal.length ?? 0) === 0 &&
      terminalDir === undefined &&
      !terminalFile &&
      (webSource || /\.html?$/u.test(path))
    ) {
      const config = manifestPath(path, viewruleConfigName, viewrulePaths);
      if (config !== undefined && viewrule.has(config)) {
        addWeb(
          path,
          scope(path, path.endsWith(".component.ts") ? ".component.ts" : ext),
          config + " + " + path,
        );
      }
    }
  }
  if (kubeReads === 32) {
    notes.add("Kubernetes manifest inspection bounded to 32 indexed YAML files.");
  }

  const detected: DetectedContract[] = [];
  for (const [key, candidate] of [...web].sort(([left], [right]) =>
    left.localeCompare(right, "en"),
  )) {
    const id = key === "" || web.size === 1 ? "web-ui" : webId(key);
    const exclusions = [...ignoredGlobs, ...uiExclusions];
    const paths = [...candidate.paths].sort();
    const signals = [...candidate.signals].sort();
    if (paths.length + exclusions.length > 32) {
      notes.add(
        "Skipped " + id + ": too many distinct source scopes; configure narrower globs manually.",
      );
      continue;
    }

    if (candidate.config !== undefined) {
      signals.unshift("Viewrule viewport matrix: " + candidate.config);
    }

    detected.push({
      contract: { ...webPreset(candidate.viewports), id, paths: [...paths, ...exclusions] },
      signals: signals.slice(0, 8),
      omittedSignals: Math.max(0, signals.length - 8),
    });
  }
  for (const kind of kinds) {
    if (kind === "web-ui") {
      continue;
    }

    const candidate = candidates.get(kind);
    if (candidate === undefined) {
      continue;
    }

    const exclusions = kind === "terminal-ui" ? [...ignoredGlobs, ...uiExclusions] : ignoredGlobs;
    const paths = [...candidate.paths].sort();
    const signals = [...candidate.signals].sort();
    if (paths.length + exclusions.length > 32) {
      notes.add(
        "Skipped " + kind + ": too many distinct source scopes; configure narrower globs manually.",
      );
      continue;
    }

    detected.push({
      contract: { ...preset(kind), paths: [...paths, ...exclusions] },
      signals: signals.slice(0, 8),
      omittedSignals: Math.max(0, signals.length - 8),
    });
  }

  return {
    detected,
    notes: [...notes],
    verification: verification.slice(0, 16).map(({ path }) => path),
    observedWorkflowAxes: workflowAxes(verification, read),
    omittedVerification: Math.max(0, verification.length - 16),
  };
}

export function personalEvidencePath(root: string): string {
  const directory = realpathSync(git(root, ["rev-parse", "--absolute-git-dir"], 4096).trim());
  const offset = relative(realpathSync(root), directory);
  if (
    !isAbsolute(offset) &&
    offset !== ".." &&
    !offset.startsWith(".." + sep) &&
    offset.split(sep)[0] !== ".git"
  ) {
    throw new PublicationError(
      "personal_policy",
      "Git metadata is inside a trackable worktree path; use private external metadata or .git.",
    );
  }

  return join(directory, "publisher-personal-evidence.json");
}

export function initializeReviewDefaults(
  root: string,
  enabled: boolean,
  scope: "repository" | "personal" = "repository",
) {
  if (!enabled) {
    return { status: "disabled" as const };
  }

  root = realpathSync(root);
  const personal = scope === "personal";
  if (!personal) {
    safePath(root, ".publisher");
  }

  const target = personal ? personalEvidencePath(root) : join(root, reviewIntakePath);
  const path = personal ? target : reviewIntakePath;

  function preserved() {
    if (personal) {
      try {
        const raw = new TextDecoder("utf-8", { fatal: true }).decode(
          readEvidenceFile(target, reviewIntakeMaxBytes, "personal evidence policy"),
        );
        if (parseReviewIntakeContract(raw).schemaVersion !== 3) {
          throw new Error("Invalid policy version");
        }
      } catch {
        return {
          status: "unavailable" as const,
          path,
          reason:
            "Preserved invalid or linked personal policy; inspect the file and correct it to a regular version 3 policy.",
        };
      }
    }

    return { status: "preserved" as const, path };
  }

  if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) {
    return preserved();
  }

  let indexed: string[];
  try {
    if (realpathSync(git(root, ["rev-parse", "--show-toplevel"], 4096).trim()) !== root) {
      return { status: "unavailable" as const, reason: "Initialize from the Git worktree root." };
    }

    indexed = git(root, ["ls-files", "--stage", "-z"], 2 * 1024 * 1024)
      .split("\0")
      .filter((line) => line !== "");
  } catch {
    return {
      status: "unavailable" as const,
      reason: "Could not read the bounded local Git index; configure review intake manually.",
    };
  }
  if (
    !personal &&
    indexed.some((line) => line.slice(line.indexOf("\t") + 1) === reviewIntakePath)
  ) {
    return {
      status: "preserved" as const,
      path,
      reason: "The index already contains review intake policy.",
    };
  }

  if (indexed.length > 20000) {
    return {
      status: "unavailable" as const,
      reason: "Git index exceeds 20,000 entries; configure review intake manually.",
    };
  }

  if (indexed.some((line) => /^[0-9]+ [a-f0-9]+ [123]\t/u.test(line))) {
    return {
      status: "unavailable" as const,
      reason: "Resolve unmerged index entries before generating review intake.",
    };
  }

  const manifestPaths = new Set(
    indexed
      .map((line) => line.slice(line.indexOf("\t") + 1))
      .filter((path) => ["package.json", "go.mod", "Cargo.toml"].includes(posix.basename(path))),
  );
  const viewrulePaths = new Set(
    indexed
      .map((line) => line.slice(line.indexOf("\t") + 1))
      .filter((path) => isViewruleConfig(path) && literalPath(path) && !excluded(path, ignored)),
  );
  const files = indexed.flatMap((line) => {
    const match = /^100(?:644|755) ([a-f0-9]{40}(?:[a-f0-9]{24})?) 0\t([\s\S]+)$/u.exec(line);
    const oid = match?.[1],
      path = match?.[2];

    return oid !== undefined && path !== undefined && literalPath(path) && !excluded(path, ignored)
      ? [{ path, oid }]
      : [];
  });
  const result = detect(files, manifestPaths, viewrulePaths, (file) => {
    try {
      return git(root, ["cat-file", "blob", file.oid], 64 * 1024);
    } catch {
      return undefined;
    }
  });
  const rules =
    !personal && lstatSync(join(root, contractPath), { throwIfNoEntry: false }) !== undefined
      ? (readContract(root).contract.review ?? defaultReviewPolicy.rules)
      : defaultReviewPolicy.rules;
  const adopted: DetectedContract[] = [];
  const serialize = () =>
    JSON.stringify(
      { ...defaultReviewPolicy, rules, evidenceContracts: adopted.map(({ contract }) => contract) },
      null,
      2,
    ) + "\n";
  for (const candidate of result.detected) {
    if (adopted.length >= 24) {
      result.notes.push(
        "Skipped " + candidate.contract.id + ": policy would exceed 24 evidence contracts.",
      );
      continue;
    }

    adopted.push(candidate);
    if (Buffer.byteLength(serialize()) > reviewIntakeMaxBytes) {
      adopted.pop();
      result.notes.push("Skipped " + candidate.contract.id + ": policy would exceed 16 KiB.");
    }
  }
  const raw = serialize();
  if (Buffer.byteLength(raw) > reviewIntakeMaxBytes) {
    return {
      status: "unavailable" as const,
      reason:
        "Shipped levels and existing scoped rules exceed 16 KiB; configure review intake manually.",
    };
  }

  parseReviewIntakeContract(raw);
  if (!personal) {
    mkdirSync(safePath(root, ".publisher"), { recursive: true });
  }

  try {
    writeFileSync(target, raw, { flag: "wx", ...(personal ? { mode: 0o600 } : {}) });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      return preserved();
    }

    throw error;
  }

  return {
    status: "created" as const,
    path,
    detected: adopted,
    notes: result.notes,
    verification: result.verification,
    observedWorkflowAxes: result.observedWorkflowAxes,
    omittedVerification: result.omittedVerification,
  };
}
