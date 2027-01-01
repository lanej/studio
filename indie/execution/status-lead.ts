import { realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Discoveries } from "../discovery/store.ts";
import { HandoffPhase } from "../discovery/model.ts";
import { packageRoot } from "../package-resources.ts";
import { processMatchesStart, run } from "../process.ts";
import { Zellij } from "../integrations/zellij.ts";
import type { Execution } from "./store.ts";

const inventory = z.object({ targets: z.array(z.unknown()) });
const leadOwner = z.object({
  ready: z.boolean(),
  process: z.object({
    pid: z.number().int().positive(),
    start_identity: z.string(),
    owner_verified: z.literal(true),
  }),
  sessions: z.array(
    z.object({ session_id: z.string(), cwd: z.string(), discovery_id: z.uuid().optional() }),
  ),
  restoration_owner: z
    .object({
      project: z.literal("zellij"),
      target: z.string(),
      pane_id: z.number().int().nonnegative(),
      identity: z.string().optional(),
    })
    .nullish(),
});

export async function locateRuntimeLead(attempt: Execution, root: string | undefined) {
  const bead = attempt.bead;
  const graph = bead?.metadata["studio.graph"];
  if (root === undefined || bead === undefined || typeof graph !== "string") {
    throw new Error("This attempt has no recorded Morris lead");
  }

  const project = realpathSync(root);
  const discoveries = new Discoveries();
  let conversation: string;
  let discoveryId: string;
  try {
    const records = discoveries
      .list(project)
      .filter(
        (row) =>
          row.revision === graph &&
          row.handoff?.phase === HandoffPhase.Complete &&
          row.handoff.target.id === attempt.project &&
          Object.values(row.graph ?? {}).includes(bead.id),
      );
    const record = records[0];
    if (records.length !== 1 || record === undefined) {
      throw new Error("Cannot identify a unique owning lead for this bead");
    }

    conversation = record.conversation;
    discoveryId = record.id;
  } finally {
    discoveries.close();
  }

  const route = { conversation, bead: bead.id, focused: false };
  const caller = process.env["ZELLIJ_SESSION_NAME"];
  if (caller === undefined) {
    return route;
  }

  try {
    const raw = await run(
      process.execPath,
      [join(packageRoot, "scripts/lifecycle.mjs"), "inventory"],
      {
        timeout: 8000,
      },
    );
    const owners = inventory.parse(JSON.parse(raw)).targets.flatMap((item) => {
      const target = leadOwner.safeParse(item);
      if (!target.success || !target.data.ready) {
        return [];
      }

      const session = target.data.sessions.find(
        (entry) => entry.discovery_id === discoveryId && entry.cwd === project,
      );
      return session === undefined ? [] : [{ ...target.data, session }];
    });
    const owner = owners[0];
    const pane = owner?.restoration_owner;
    if (owners.length !== 1 || !owner || pane?.target !== caller || pane.identity === undefined) {
      return route;
    }

    const zellij = new Zellij(caller);
    if (
      zellij.identity !== pane.identity ||
      !(await zellij.panes()).some(
        (entry) =>
          entry.id === pane.pane_id && !entry.is_plugin && !entry.exited && entry.is_selectable,
      ) ||
      !(await processMatchesStart(owner.process.pid, owner.process.start_identity))
    ) {
      return route;
    }

    await zellij.focus(pane.pane_id);
    return { ...route, conversation: owner.session.session_id, focused: true };
  } catch {
    return route;
  }
}
