import { isMap, isScalar, isSeq, LineCounter, parseDocument } from "yaml";

const unresolved = Symbol("unresolved YAML value");

function field(node: unknown, key: string): unknown {
  if (node === undefined) {
    return undefined;
  }

  if (!isMap(node)) {
    return unresolved;
  }

  const value: unknown = node.get(key, true);
  // Do not infer an omitted setting when an unsupported merge could supply it.
  return value === undefined && node.has("<<") ? unresolved : value;
}

function text(node: unknown): string | undefined {
  return isScalar(node) && typeof node.value === "string" ? node.value : undefined;
}

function configuredShell(node: unknown): unknown {
  return field(field(field(node, "defaults"), "run"), "shell");
}

function shellLanguage(node: unknown): string | undefined {
  const value = text(node);
  if (value === undefined || value.includes("${{")) {
    return undefined;
  }

  const executable = value.trim().split(/\s+/u)[0]?.split("/").at(-1);
  if (executable === undefined) {
    return undefined;
  }

  switch (executable) {
    case "bash":
    case "sh":
    case "zsh":
    case "ksh":
      return "bash";
    case "python":
    case "python3":
      return "python";
    case "pwsh":
    case "powershell":
      return "powershell";
    default:
      return undefined;
  }
}

function labelLanguage(label: string): string | undefined {
  if (/^windows(?:-(?:latest|\d))/iu.test(label) || label.toLowerCase() === "windows") {
    return "powershell";
  }

  if (/^(?:ubuntu|macos)-(?:latest|\d)/iu.test(label) || /^(?:linux|macos)$/iu.test(label)) {
    return "bash";
  }

  return undefined;
}

function runnerLanguage(node: unknown): string | undefined {
  if (isMap(node)) {
    return runnerLanguage(field(node, "labels"));
  }

  const label = text(node);
  if (label !== undefined) {
    return labelLanguage(label);
  }

  if (!isSeq(node)) {
    return undefined;
  }

  const languages = new Set<string>();
  for (const item of node.items) {
    const value = text(item);
    if (value === undefined || value.includes("${{")) {
      return undefined;
    }

    const language = labelLanguage(value);
    if (language !== undefined) {
      languages.add(language);
    }
  }
  return languages.size === 1 ? languages.values().next().value : undefined;
}

function defaultLanguage(job: unknown): string | undefined {
  const runner = field(job, "runs-on");
  const expression = text(runner)?.match(/^\$\{\{\s*matrix\.([A-Za-z_][\w-]*)\s*\}\}$/u);
  const axis = expression?.[1];
  if (axis === undefined) {
    return runnerLanguage(runner);
  }

  const matrix = field(field(job, "strategy"), "matrix");
  const values = field(matrix, axis);
  const candidates: unknown[] = isSeq(values) ? [...values.items] : [];
  if (values !== undefined && !isSeq(values)) {
    return undefined;
  }

  const include = field(matrix, "include");
  if (include !== undefined && !isSeq(include)) {
    return undefined;
  }

  if (isSeq(include)) {
    for (const entry of include.items) {
      const value = field(entry, axis);
      if (value !== undefined) {
        candidates.push(value);
      } else if (values === undefined) {
        return undefined;
      }
    }
  }

  const languages = candidates.map(runnerLanguage);
  const first = languages[0];

  return first !== undefined && languages.every((language) => language === first)
    ? first
    : undefined;
}

/** Languages of physical source lines inside a workflow's multiline run blocks. */
export function workflowRunLanguages(source: string): ReadonlyMap<number, string> {
  const languages = new Map<number, string>();
  if (Buffer.byteLength(source) > 1024 * 1024) {
    return languages;
  }

  try {
    const lines = new LineCounter();
    const document = parseDocument(source, { lineCounter: lines });
    if (document.errors.length > 0 || !isMap(document.contents)) {
      return languages;
    }

    const workflow = document.contents;
    const jobs = field(workflow, "jobs");
    if (!isMap(jobs)) {
      return languages;
    }

    for (const { value: job } of jobs.items) {
      if (!isMap(job)) {
        continue;
      }

      const steps = field(job, "steps");
      if (!isSeq(steps)) {
        continue;
      }

      for (const step of steps.items) {
        if (!isMap(step)) {
          continue;
        }

        const run = field(step, "run");
        if (
          !isScalar(run) ||
          (run.type !== "BLOCK_LITERAL" && run.type !== "BLOCK_FOLDED") ||
          !run.range
        ) {
          continue;
        }

        const shell = field(step, "shell") ?? configuredShell(job) ?? configuredShell(workflow);
        const language = shell === undefined ? defaultLanguage(job) : shellLanguage(shell);
        if (language === undefined) {
          continue;
        }

        const first = lines.linePos(run.range[0]).line + 1;
        const end = lines.linePos(run.range[1]);
        const last = end.line - (end.col === 1 ? 1 : 0);
        for (let line = first; line <= last; line++) {
          languages.set(line, language);
        }
      }
    }
  } catch {
    // Syntax decoration remains optional for malformed or exceptionally deep YAML.
  }
  return languages;
}
