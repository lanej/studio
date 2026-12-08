import { describe, expect, test } from "bun:test";
import { interrogationContinuation } from "../discovery/interrogation-continuation.ts";

const open = { hasGaps: true, awaitingAnswer: false, postFreeze: false };

describe("Socrates turn continuation", () => {
  test("continued turns keep advancing while consequential state changes", () => {
    expect(interrogationContinuation({ ...open, hasProgress: true })).toBe("continue");
    // This second automatic turn is not treated as a one-shot continuation.
    expect(interrogationContinuation({ ...open, hasProgress: true })).toBe("continue");
  });

  test("stops rather than spinning without meaningful progress", () => {
    expect(interrogationContinuation({ ...open, hasProgress: false })).toBe("stalled");
  });

  test("waits for an unanswered operator question", () => {
    expect(interrogationContinuation({ ...open, hasProgress: true, awaitingAnswer: true })).toBe("waiting");
  });

  test("does not continue when all gaps are resolved", () => {
    expect(interrogationContinuation({ ...open, hasGaps: false, hasProgress: true })).toBe("complete");
  });

  test("permits one post-freeze follow-up without a draft mutation", () => {
    expect(interrogationContinuation({ ...open, hasProgress: false, postFreeze: true })).toBe("continue");
  });
});
