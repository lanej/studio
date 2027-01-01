import { compact, fatalLogLine, genericExit, logExcerpt } from "./excerpts.js";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";

const timestamp = Type.Union([Type.String(), Type.Null()]);
const job = Type.Object({
  id: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  run_id: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  steps: Type.Array(
    Type.Object({
      name: Type.Optional(Type.String()),
      conclusion: Type.Union([Type.String(), Type.Null()]),
      started_at: timestamp,
      completed_at: timestamp,
    }),
  ),
});
const identifiedJob = Type.Object({
  ...job.properties,
  check_run_url: Type.String(),
  head_sha: Type.String(),
  name: Type.String(),
});

function failedWindows(steps: Static<typeof job>["steps"]) {
  const windows = steps.flatMap((step, index) => {
    if (step.conclusion !== "failure" && step.conclusion !== "timed_out") {
      return [];
    }

    const start = Date.parse(step.started_at ?? ""),
      end = Date.parse(step.completed_at ?? "");
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      throw new Error("Failed step timing unavailable");
    }

    // GitHub reports step boundaries to the second. Stop before the next step can contribute log lines.
    const next = steps
      .slice(index + 1)
      .map((candidate) => Date.parse(candidate.started_at ?? ""))
      .find(Number.isFinite);
    if (next !== undefined && next < start) {
      throw new Error("Job step timings are out of order");
    }

    const previousEnd = steps.slice(0, index).reduce((last, candidate) => {
      const completed = Date.parse(candidate.completed_at ?? "");
      return Number.isFinite(completed) ? Math.max(completed, last) : last;
    }, -Infinity);

    return [
      {
        start,
        possibleStart: Math.max(start, previousEnd),
        possibleEnd: Math.min(end, next ?? Infinity) + 1000,
        certainStart: Math.max(start, previousEnd + 1000),
        end: Math.min(end + 1000, next ?? Infinity),
        name: step.name,
      },
    ];
  });
  if (windows.length === 0) {
    throw new Error("Failed step evidence unavailable");
  }

  return windows;
}

// An exact provider annotation can corroborate a frame in the second shared with setup or cleanup.
export function possibleFailedStepWindows(metadata: unknown): { start: number; end: number }[] {
  if (!Check(job, metadata)) {
    return [];
  }

  try {
    return failedWindows(metadata.steps).map(({ possibleStart: start, possibleEnd: end }) => ({
      start,
      end,
    }));
  } catch {
    return [];
  }
}

function logTime(line: string): number {
  return Date.parse(/^\uFEFF?(\d{4}-\d\d-\d\dT\S+)/u.exec(line)?.[1] ?? "");
}

export function failedStepLogs(
  log: string,
  metadata: unknown,
  expected: { job: string; run: string },
): string {
  if (!Check(job, metadata)) {
    throw new Error("Invalid GitHub job metadata");
  }

  if (String(metadata.id) !== expected.job || String(metadata.run_id) !== expected.run) {
    throw new Error("Job metadata does not match the failed-run evidence");
  }

  const windows = failedWindows(metadata.steps);

  return log
    .split("\n")
    .filter((line) => {
      const at = logTime(line);
      return windows.some((window) => at >= window.start && at < window.end);
    })
    .join("\n");
}

interface JobIdentity {
  repository: string;
  run: string;
  job: string;
  checkId: string;
  headSha: string;
  name: string;
}

export function matchesFailedJob(
  metadata: unknown,
  expected: JobIdentity,
): metadata is Static<typeof identifiedJob> {
  const checkId = /^run:([1-9][0-9]*)$/u.exec(expected.checkId)?.[1];

  return (
    Check(identifiedJob, metadata) &&
    checkId !== undefined &&
    String(metadata.id) === expected.job &&
    String(metadata.run_id) === expected.run &&
    metadata.head_sha === expected.headSha &&
    metadata.name === expected.name &&
    metadata.check_run_url.toLowerCase() ===
      `https://api.github.com/repos/${expected.repository.toLowerCase()}/check-runs/${checkId}`
  );
}

export function verifiedJobFailure(
  log: string,
  metadata: unknown,
  expected: JobIdentity,
): { excerpt: string; step?: string } | undefined {
  if (!matchesFailedJob(metadata, expected)) {
    return undefined;
  }

  let windows;
  try {
    windows = failedWindows(metadata.steps);
  } catch {
    return undefined;
  }
  const groups = windows.map((window) => ({ ...window, lines: new Array<string>() }));
  for (const line of log.split("\n")) {
    const at = logTime(line);
    groups.find((window) => at >= window.certainStart && at < window.end)?.lines.push(line);
  }
  let first: { excerpt: string; step?: string } | undefined;
  for (const group of groups) {
    const excerpt = logExcerpt(group.lines.join("\n"));
    if (excerpt === undefined) {
      continue;
    }

    const step = compact((group.name ?? "").replace(/\s+/gu, " "), 160);
    const result = { excerpt, ...(step === "" ? {} : { step }) };
    if (fatalLogLine.test(excerpt.split("\n", 1)[0] ?? "")) {
      return result;
    }

    if (first === undefined || (genericExit.test(first.excerpt) && !genericExit.test(excerpt))) {
      first = result;
    }
  }
  return first;
}
