import { assertCurrentFiles, seedRevision } from "./markdown.ts";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { stateDirectory } from "../config/state.ts";
import {
  commitOperation,
  initializeOperationWitnesses,
  transaction,
  type OperationWitness,
} from "../planning/operation-witness.ts";
import { LeadMode, type PlanWorkers } from "../planning/plan.ts";
import { discoverySchema, HandoffPhase, type Discovery, type DiscoveryHandoff } from "./model.ts";
import { bindHandoffApproval, prepareHandoff, reconcileLocalProgress } from "./plan.ts";
import { freezeReviewedSpecification, prepareSpecificationFreeze } from "../socrates/freeze.ts";
import { SpecStatus } from "../socrates/spec.ts";

/** Discovery is private conversational state, not another task backlog. */
export class Discoveries {
  private readonly db: Database;
  constructor(private readonly directory = stateDirectory()) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new Database(join(directory, "discoveries.sqlite"), {
      create: true,
    });
    this.db.run("PRAGMA busy_timeout=5000");
    this.db.run(
      "CREATE TABLE IF NOT EXISTS discoveries (id TEXT PRIMARY KEY, project TEXT NOT NULL, record TEXT NOT NULL)",
    );
    initializeOperationWitnesses(this.db);
  }
  beginHandoff(
    expected: Discovery,
    target: DiscoveryHandoff["target"],
    owner?: DiscoveryHandoff["owner"],
    recoverPending = false,
    workers?: PlanWorkers,
    specificationApprovalAt?: string,
    supervisionSession?: string,
  ): Discovery {
    const approval = bindHandoffApproval(expected);

    return this.change(
      approval.id,
      (row) => {
        const handoff = prepareHandoff(row, approval, {
          target,
          owner,
          recoverPending,
          workers,
          includeSpecificationApproval: specificationApprovalAt !== undefined,
        });
        if (specificationApprovalAt !== undefined) {
          const review = prepareSpecificationFreeze(row, "discovery");
          if (review.kind !== "ready") {
            throw new Error("The specification is no longer ready for approval");
          }

          row.specification = freezeReviewedSpecification(review, row, specificationApprovalAt);
        }

        const supervision =
          row.handoff?.supervision ??
          (supervisionSession === undefined
            ? undefined
            : { session: supervisionSession, dispatched: [], received: [] });
        row.handoff = {
          ...handoff,
          operation: handoff.operation ?? randomUUID(),
          ...(supervision === undefined ? {} : { supervision }),
        };
      },
      true,
    );
  }
  close(): void {
    this.db.close();
  }
  list(project: string): Discovery[] {
    return this.db
      .query("SELECT record FROM discoveries WHERE project=? ORDER BY rowid DESC")
      .all(realpathSync(project))
      .map(decode);
  }
  find(id: string): Discovery | undefined {
    const row = this.db.query("SELECT record FROM discoveries WHERE id=?").get(id);
    return row === null ? undefined : decode(row);
  }
  get(id: string): Discovery {
    const record = this.find(id);
    if (!record) {
      throw new Error(`Unknown discovery: ${id}`);
    }

    return record;
  }
  create(
    project: string,
    conversation: string,
    title: string,
    openSpec?: Discovery["openSpec"],
  ): Discovery {
    const record: Discovery = {
      id: randomUUID(),
      title,
      project: realpathSync(project),
      conversation,
      revision: randomUUID(),
      history: [],
      ...(openSpec === undefined ? {} : { openSpec }),
      leadPlan: { mode: LeadMode.Planning, draft: null },
    };
    return this.insert(record);
  }
  reviseHandoff(expected: Discovery, conversation: string): Discovery {
    return transaction(this.db, () => {
      const previous = this.get(expected.id);
      const specification = previous.specification;
      const root = previous.graph?.["root"];
      if (
        previous.revision !== expected.revision ||
        previous.handoff?.phase !== HandoffPhase.Complete ||
        previous.approved === undefined ||
        specification?.status !== SpecStatus.Frozen ||
        root === undefined
      ) {
        throw new Error("Select a completed handoff with an approved specification to revise");
      }

      const existing = this.list(previous.project).find(
        (record) =>
          record.revises?.discovery === previous.id &&
          record.conversation === conversation &&
          record.handoff === undefined &&
          record.approved === undefined,
      );
      if (existing !== undefined) {
        return existing;
      }

      const revision = randomUUID();

      return this.insert({
        id: randomUUID(),
        title: `${previous.title} · revision ${String(specification.version + 1)}`,
        project: previous.project,
        conversation,
        revision,
        revises: { discovery: previous.id, root },
        specification: {
          ...specification,
          version: specification.version + 1,
          status: SpecStatus.Interrogating,
          acceptedRevision: revision,
          approvalAt: undefined,
          coverageRevision: undefined,
        },
        history: [...previous.history, specification],
        leadPlan: { mode: LeadMode.Planning, draft: null },
      });
    });
  }
  private insert(record: Discovery): Discovery {
    const checked = discoverySchema.parse(record);
    seedRevision(checked, this.directory);
    this.db
      .query("INSERT INTO discoveries VALUES (?,?,?)")
      .run(checked.id, checked.project, JSON.stringify(checked));
    return checked;
  }
  change(id: string, update: (record: Discovery) => void, handoff = false): Discovery {
    return transaction(this.db, () => this.update(id, update, handoff));
  }
  changeWithWitness(
    id: string,
    operationId: string,
    command: string,
    update: (record: Discovery) => void,
    result: (record: Discovery) => string,
  ): OperationWitness {
    return commitOperation(this.db, id, operationId, command, () =>
      result(this.update(id, update)),
    );
  }
  private update(id: string, update: (record: Discovery) => void, handoff = false): Discovery {
    const record = this.get(id);
    if (!handoff && record.handoff && record.handoff.phase !== HandoffPhase.Complete) {
      throw new Error(
        "The approved handoff is pending or uncertain; reconcile it before editing this discovery",
      );
    }

    const native = record.openSpec;
    const retained = record.handoff !== undefined || record.approved !== undefined;
    const previous = record.specification;
    const status = previous?.status;
    const source = previous?.markdown;
    const coverage = previous?.coverageRevision;
    const previousDraft = record.localProgress
      ? structuredClone(record.leadPlan.draft)
      : record.leadPlan.draft;
    update(record);
    if (
      !retained &&
      record.specification?.markdown &&
      (record.handoff ||
        record.approved !== undefined ||
        (record.specification.status === SpecStatus.Frozen && status !== SpecStatus.Frozen) ||
        record.specification.markdown !== source ||
        record.specification.coverageRevision !== coverage)
    ) {
      assertCurrentFiles(record, this.directory);
    }

    const checked = discoverySchema.parse(record);
    if (native && !checked.openSpec) {
      throw new Error("Native discovery binding cannot be silently removed");
    }

    if (
      checked.openSpec &&
      (checked.specification ||
        checked.leadPlan.draft !== null ||
        checked.localProgress ||
        checked.approved !== undefined ||
        checked.handoff ||
        checked.graph ||
        checked.openSpec.project !== checked.project)
    ) {
      throw new Error(
        "Native OpenSpec discoveries cannot maintain a parallel Studio plan or handoff",
      );
    }

    reconcileLocalProgress(checked, previousDraft);
    this.db.query("UPDATE discoveries SET record=? WHERE id=?").run(JSON.stringify(checked), id);
    return checked;
  }
}

function decode(value: unknown): Discovery {
  return discoverySchema.parse(JSON.parse(z.object({ record: z.string() }).parse(value).record));
}
