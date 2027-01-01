import { type Attempts, Phase } from "./interactive-attempts.ts";
import { LeadMode } from "../planning/plan.ts";
import { BeadChanged } from "../tasks/service-contracts.ts";
import { TaskBeads } from "../tasks/service.ts";
import type { Verification } from "./verification-contract.ts";
import { gitState, runCheck } from "./verification-checks.ts";

export async function submitResult(
  db: Attempts,
  id: string,
  summary: string,
  signal?: AbortSignal,
): Promise<string> {
  if (summary.trim().length === 0 || summary.length > 4000) {
    throw new Error("Supply a result summary of 1–4000 characters");
  }

  const previous = db.get(id);
  const service = new TaskBeads(previous.source);
  if (previous.phase === Phase.Closed) {
    return "This result is already recorded and the bead is closed";
  }

  if (
    (previous.phase === Phase.Reconcile || previous.phase === Phase.Checking) &&
    previous.verification !== null &&
    previous.verification.exitCode === 0 &&
    (await service.closedWith(previous.bead.id, id, previous.verification))
  ) {
    db.change(id, (row) => {
      row.phase = Phase.Closed;
      row.message = "Confirmed the previously submitted result";
    });
    return "Beads confirmed the previous result and closure";
  }

  const current = db.change(id, (row) => {
    if (row.leadPlan && row.leadPlan.mode !== LeadMode.Implementing) {
      throw new Error("Approve the lead plan before submitting a result");
    }

    if (
      row.phase !== Phase.Running &&
      row.phase !== Phase.CheckFailed &&
      row.phase !== Phase.Verified
    ) {
      throw new Error(
        `Result submission requires a running worker. Current state: ${row.phase}. ${row.message}`,
      );
    }

    row.phase = Phase.Checking;
    row.message = "Verifying the accepted result";
    row.verification = null;
  });
  const verification: Verification = {
    summary: summary.trim(),
    check: current.check,
    exitCode: null,
    gitHead: "",
    gitState: "",
    output: "",
  };
  let phase = Phase.NeedsReview;
  try {
    if (current.checkout === null || current.revision === null) {
      throw new Error("Managed checkout or accepted revision is missing");
    }

    const { path, branch } = current.checkout;
    await service.requireCurrent(current.bead, current.revision, id);
    Object.assign(verification, await gitState(path, branch));
    if (current.check.length === 0 || current.bead.acceptance_criteria.trim().length === 0) {
      throw new Error(
        "Human review is required because the accepted task has no complete machine-verifiable criteria",
      );
    }

    phase = Phase.CheckFailed;
    Object.assign(verification, await runCheck(current.check, path, signal));
    if (verification.exitCode !== 0) {
      throw new Error(`The agreed check exited with ${String(verification.exitCode)}`);
    }

    phase = Phase.NeedsReview;
    if (current.source.reviewOnly === true) {
      throw new Error("The agreed check passed. This Beads service requires human review");
    }

    const after = await gitState(path, branch);
    if (after.gitState !== verification.gitState || after.gitHead !== verification.gitHead) {
      throw new Error("The tested Git state changed while the check ran");
    }

    await service.requireCurrent(current.bead, current.revision, id);
    signal?.throwIfAborted();
    if (current.leadPlan) {
      db.change(id, (row) => {
        row.phase = Phase.Verified;
        row.verification = verification;
        row.message = "Verification passed. Waiting for Publisher delivery and confirmed merge";
      });
      return "Verification passed. The bead remains in progress until delivery is confirmed.";
    }

    // The evidence must survive a process exit after Beads commits and before local confirmation.
    db.change(id, (row) => {
      row.verification = verification;
      row.message = "Confirming the result in Beads";
    });
    phase = Phase.Reconcile;
    await service.complete(current.bead, current.revision, id, verification, signal);
    db.change(id, (row) => {
      row.phase = Phase.Closed;
      row.message = "Beads confirmed the evidence and closure";
    });
    return `Agreed check passed. Beads recorded the evidence and closed ${current.bead.id}`;
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    if (cause instanceof BeadChanged || (signal?.aborted === true && cause === signal.reason)) {
      phase = Phase.NeedsReview;
    }

    if (phase !== Phase.Reconcile) {
      verification.reason = reason;
    }

    db.change(id, (row) => {
      row.phase = phase;
      row.message = reason;
      row.verification = verification;
    });
    return reason;
  }
}
