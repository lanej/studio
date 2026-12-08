/** Host-level decision after a settled Socrates turn. */
export interface InterrogationContinuation {
  readonly hasGaps: boolean;
  readonly hasProgress: boolean;
  readonly awaitingAnswer: boolean;
  readonly postFreeze: boolean;
}

export function interrogationContinuation({
  hasGaps,
  hasProgress,
  awaitingAnswer,
  postFreeze,
}: InterrogationContinuation): "continue" | "waiting" | "complete" | "stalled" {
  if (awaitingAnswer) return "waiting";
  if (!hasGaps) return "complete";
  if (hasProgress || postFreeze) return "continue";
  return "stalled";
}
