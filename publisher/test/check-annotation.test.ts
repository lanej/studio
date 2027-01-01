import { expect, test } from "bun:test";
import { annotationLogExcerpt, failedCheckAnnotation } from "../src/tracking/check-annotation.js";

const frame = "at /Users/runner/work/studio/studio/scripts/test-standalone.ts:181:38";
const syntax = 'SyntaxError: JSON Parse error: Unexpected identifier "keybindings"';
const source = {
  annotation_level: "failure",
  message: frame,
  path: "scripts/test-standalone.ts",
  start_line: 181,
};
const exit = {
  annotation_level: "failure",
  message: "Process completed with exit code 1.",
  path: ".github",
  start_line: 1,
};
const stamp = (s: string, t = 1) => `2026-12-05T01:00:0${String(t)}.000Z ${s}`;

test("failure annotations retain their own repository location and diagnostic", () => {
  expect(failedCheckAnnotation([exit, { ...source, annotation_level: "warning" }, source])).toEqual(
    {
      excerpt: frame,
      path: source.path,
      line: 181,
    },
  );
  expect(failedCheckAnnotation([exit])).toEqual({ excerpt: exit.message });
  expect(
    failedCheckAnnotation([
      null,
      false,
      { annotation_level: "failure", message: " ", title: "\u001b[31mParse failed\u001b[0m" },
    ]),
  ).toEqual({ excerpt: "Parse failed" });
  expect(failedCheckAnnotation({ annotations: [source] })).toBeUndefined();
  expect(
    failedCheckAnnotation([
      { ...source, annotation_level: "notice" },
      { annotation_level: "failure", message: 3 },
    ]),
  ).toBeUndefined();
});

test("annotations bound the search and the excerpt, and omit unsafe locations", () => {
  for (const path of [
    "/Users/secret",
    "../secret",
    "lib/../secret",
    "https://example.org/secret",
    "C:/secret",
    "folder\\secret",
    "test/\nfile",
    "\u202etest.ts",
  ]) {
    expect(failedCheckAnnotation([{ ...source, path }])).toEqual({ excerpt: frame });
  }
  for (const start_line of [-1, 1.5, 4_294_967_296]) {
    expect(failedCheckAnnotation([{ ...source, start_line }])).toEqual({
      excerpt: frame,
      path: source.path,
    });
  }
  const limited = failedCheckAnnotation([{ ...source, message: "界".repeat(1000) }]);
  expect(limited?.excerpt).toEndWith("…");
  expect(Buffer.byteLength(limited?.excerpt ?? "")).toBeLessThanOrEqual(480);
  expect(failedCheckAnnotation([...Array.from({ length: 100 }, () => exit), source])).toEqual({
    excerpt: exit.message,
  });
});

test("annotation ranges preserve a valid inclusive end only when it follows a valid start", () => {
  const firstLine = { excerpt: frame, path: source.path, line: 181 };
  expect(failedCheckAnnotation([{ ...source, end_line: 185 }])).toEqual({
    ...firstLine,
    endLine: 185,
  });
  for (const end_line of [undefined, 181, 179, 184.5, 4_294_967_296, "185"]) {
    expect(failedCheckAnnotation([{ ...source, end_line }])).toEqual(firstLine);
  }
  expect(failedCheckAnnotation([{ ...source, start_line: null, end_line: 185 }])).toEqual({
    excerpt: frame,
    path: source.path,
  });
  expect(failedCheckAnnotation([{ ...source, path: "../src", end_line: 185 }])).toEqual({
    excerpt: frame,
  });
});

function step(conclusion: string, start: number, end: number) {
  return {
    conclusion,
    started_at: `2026-12-05T01:00:0${String(start)}Z`,
    completed_at: `2026-12-05T01:00:0${String(end)}Z`,
  };
}

const job = {
  id: 24,
  run_id: 5,
  steps: [step("success", 0, 1), step("failure", 1, 4), step("success", 4, 7)],
};

test("an exact annotated stack frame recovers its preceding exception with no inferred step", () => {
  const log = [stamp(syntax), stamp("    " + frame, 2)].join("\n");
  expect(annotationLogExcerpt(log, frame, job)).toBe(`${syntax}\n${frame}`);
  expect(annotationLogExcerpt(log, frame.replace("181:38", "181:39"), job)).toBe(
    frame.replace("181:38", "181:39"),
  );
  expect(annotationLogExcerpt(log, exit.message, job)).toBe(exit.message);
  for (const mismatch of [
    [stamp(syntax), stamp(""), stamp(frame)],
    [syntax, stamp(frame)],
    [stamp(syntax, 2), stamp(frame, 1)],
    [stamp(syntax), stamp(frame), stamp("Error: unrelated"), stamp(frame)],
    [stamp(syntax), stamp(frame), stamp("separate invocation"), stamp(frame)],
  ]) {
    expect(annotationLogExcerpt(mismatch.join("\n"), frame, job)).toBe(frame);
  }
});

test("only the failed step and its shared boundary seconds corroborate a provider frame", () => {
  const failedBoundary = [stamp(syntax, 4), stamp(frame, 4)].join("\n");
  const setup = [stamp("TypeError: expected during setup", 0), stamp(frame, 0)].join("\n");
  const cleanup = [stamp("Error: unrelated cleanup", 5), stamp(frame, 5)].join("\n");
  expect(annotationLogExcerpt(setup, frame, job)).toBe(frame);
  expect(annotationLogExcerpt(cleanup, frame, job)).toBe(frame);
  expect(annotationLogExcerpt([setup, failedBoundary, cleanup].join("\n"), frame, job)).toBe(
    `${syntax}\n${frame}`,
  );
  expect(annotationLogExcerpt([stamp(syntax, 0), stamp(frame, 1)].join("\n"), frame, job)).toBe(
    frame,
  );
  expect(annotationLogExcerpt(failedBoundary, frame, undefined)).toBe(frame);
  expect(
    annotationLogExcerpt(failedBoundary, frame, { ...job, steps: [step("success", 1, 4)] }),
  ).toBe(frame);
  expect(
    annotationLogExcerpt(failedBoundary, frame, { ...job, steps: [step("timed_out", 1, 4)] }),
  ).toBe(`${syntax}\n${frame}`);
});
