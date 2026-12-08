/** Host-level decision after a settled Socrates turn. */
export interface InterrogationContinuation {
  readonly hasGaps: boolean;
  readonly hasProgress: boolean;
  readonly postFreeze: boolean;
}

export function interrogationContinuation({
  hasGaps,
  hasProgress,
  postFreeze,
}: InterrogationContinuation): "continue" | "complete" | "stalled" {
  if (!hasGaps) return "complete";
  if (hasProgress || postFreeze) return "continue";
  return "stalled";
}
