import { describe, expect, test } from "bun:test";
import {
  acceptedResearchReceipt,
  interrogationContinuation,
} from "../discovery/interrogation-continuation.ts";

const open = { hasGaps: true, postFreeze: false };

describe("Morris turn continuation", () => {
  test("accepts only a completed research finding for the current discovery", () => {
    const discovery = "f158cdb7-aad2-4e45-80d6-7bbebae23d15";
    const receipt = { purpose: "research", discovery, state: "complete", bindingChanged: false };
    expect(acceptedResearchReceipt(receipt, discovery)).toBe(true);
    expect(acceptedResearchReceipt(receipt, "2c28a828-c0f6-4ca2-a01c-bad9f362a52f")).toBe(false);
    expect(acceptedResearchReceipt({ ...receipt, bindingChanged: true }, discovery)).toBe(false);
    expect(acceptedResearchReceipt({ ...receipt, state: "failed" }, discovery)).toBe(false);
    expect(acceptedResearchReceipt({ ...receipt, purpose: "inspection" }, discovery)).toBe(false);
    expect(acceptedResearchReceipt(undefined, discovery)).toBe(false);
  });

  test("one completed research result unblocks a subsequent interrogation turn", () => {
    expect(interrogationContinuation({ ...open, hasProgress: true })).toBe("continue");
    expect(interrogationContinuation({ ...open, hasProgress: false })).toBe("stalled");
  });

  test("continued turns keep advancing while consequential state changes", () => {
    expect(interrogationContinuation({ ...open, hasProgress: true })).toBe("continue");
    // This second automatic turn is not treated as a one-shot continuation.
    expect(interrogationContinuation({ ...open, hasProgress: true })).toBe("continue");
  });

  test("stops rather than spinning without meaningful progress", () => {
    expect(interrogationContinuation({ ...open, hasProgress: false })).toBe("stalled");
  });

  test("does not continue when all gaps are resolved", () => {
    expect(interrogationContinuation({ ...open, hasGaps: false, hasProgress: true })).toBe(
      "complete",
    );
  });

  test("permits one post-freeze follow-up without a draft mutation", () => {
    expect(interrogationContinuation({ ...open, hasProgress: false, postFreeze: true })).toBe(
      "continue",
    );
  });
});
