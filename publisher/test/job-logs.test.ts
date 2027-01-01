import { expect, test } from "bun:test";
import { verifiedJobFailure } from "../src/tracking/job-logs.js";

const expected = {
  repository: "owner/repo",
  job: "81",
  run: "92",
  checkId: "run:37",
  headSha: "a".repeat(40),
  name: "build",
};
const stamp = (second: number) => `2026-12-05T01:00:${String(second).padStart(2, "0")}Z`;
const step = (name: string, conclusion: string, start: number, end: number) => ({
  name,
  conclusion,
  started_at: stamp(start),
  completed_at: stamp(end),
});
const metadata = {
  id: 81,
  run_id: 92,
  head_sha: expected.headSha,
  name: "build",
  check_run_url: "https://api.github.com/repos/OWNER/repo/check-runs/37",
  steps: [
    step("compile", "failure", 4, 9),
    step("unit tests", "timed_out", 10, 19),
    step("cleanup", "success", 19, 20),
  ],
};
const log = [
  `${stamp(5)} Error: compiler failed`,
  `${stamp(12)} \u001b[31mFATAL ERROR: out of memory\u001b[0m`,
  `${stamp(13)} at worker.ts:44`,
  `${stamp(19)} FATAL ERROR: cleanup sentinel`,
].join("\n");

test("verified job diagnostics belong to the requested check, repository, job and head", () => {
  for (const mismatch of [
    { id: 99 },
    { run_id: 93 },
    { head_sha: "b".repeat(40) },
    { name: "another job" },
    { check_run_url: "https://api.github.com/repos/fork/repo/check-runs/37" },
    { check_run_url: "https://api.github.com/repos/owner/repo/check-runs/38" },
    { check_run_url: "https://api.github.com.example/repos/owner/repo/check-runs/37" },
  ]) {
    expect(verifiedJobFailure(log, { ...metadata, ...mismatch }, expected)).toBeUndefined();
  }
  expect(verifiedJobFailure(log, metadata, { ...expected, checkId: "37" })).toBeUndefined();
});

test("the fatal excerpt and its step come from the same failed execution window", () => {
  expect(verifiedJobFailure(log, metadata, expected)).toEqual({
    excerpt: "FATAL ERROR: out of memory\nat worker.ts:44",
    step: "unit tests",
  });
  const firstOnly = [
    `${stamp(8)} Error: compiler failed`,
    `${stamp(13)} unrelated later step output`,
  ].join("\n");
  expect(verifiedJobFailure(firstOnly, metadata, expected)).toEqual({
    excerpt: "Error: compiler failed",
    step: "compile",
  });
  const wrapperThenError = [
    `${stamp(5)} ##[error]Process completed with exit code 1.`,
    `${stamp(15)} SyntaxError: invalid JSON`,
  ].join("\n");
  expect(verifiedJobFailure(wrapperThenError, metadata, expected)).toEqual({
    excerpt: "SyntaxError: invalid JSON",
    step: "unit tests",
  });
  const ambiguous = {
    ...metadata,
    steps: [step("setup", "success", 1, 10), step("compile", "failure", 10, 19)],
  };
  expect(
    verifiedJobFailure(`${stamp(10)} Error: ambiguous boundary`, ambiguous, expected),
  ).toBeUndefined();
  const longError = Array.from(
    { length: 6 },
    (_, i) => `${stamp(5)} Error: ${String(i)} ${"界".repeat(400)}`,
  ).join("\n");
  const bounded = verifiedJobFailure(longError, metadata, expected);
  expect(bounded?.step).toBe("compile");
  expect(Buffer.byteLength(bounded?.excerpt ?? "")).toBeLessThanOrEqual(480);
  expect(bounded?.excerpt).toEndWith("…");
});
