import { Type, type Static } from "typebox";
import { ModelCapability, ReasoningLevel } from "../config.ts";
import { draftSchema, TaskDelivery, type LeadDraft } from "./plan.ts";

export const planTaskParameters = Type.Object({
  key: Type.String(),
  title: Type.String({
    description: "One short action in plain text. Omit Markdown and status markers.",
  }),
  description: Type.String(),
  acceptance: Type.String(),
  blockedBy: Type.Optional(Type.Array(Type.String())),
  requirements: Type.Optional(Type.Array(Type.String())),
  owns: Type.Optional(Type.Array(Type.String())),
  hold: Type.Optional(Type.Boolean()),
  delivery: Type.Optional(Type.Enum(TaskDelivery)),
  check: Type.Optional(
    Type.Array(Type.String(), {
      description:
        'One executable argv array. The first element is the program and each remaining element is one argument. Do not supply shell expressions or multiple commands. Example: ["/usr/bin/grep", "-qx", "alpha", "one.txt"].',
    }),
  ),
  assignment: Type.Object({
    capability: Type.Enum(ModelCapability),
    reasoning: Type.Enum(ReasoningLevel),
  }),
});

const position = Type.Union([Type.String(), Type.Null()], {
  description: "Place the task after this key. Use null to place it first.",
});
const operation = Type.Union([
  Type.Object({
    op: Type.Literal("add"),
    task: Type.Object({
      ...planTaskParameters.properties,
      assignment: Type.Optional(planTaskParameters.properties.assignment),
    }),
    after: position,
  }),
  Type.Object({
    op: Type.Literal("amend"),
    key: Type.String(),
    changes: Type.Partial(Type.Omit(planTaskParameters, ["key"]), {
      additionalProperties: false,
      minProperties: 1,
    }),
  }),
  Type.Object({ op: Type.Literal("remove"), key: Type.String() }),
  Type.Object({ op: Type.Literal("move"), key: Type.String(), after: position }),
]);

export const planUpdateParameters = Type.Object({
  expectedRevision: Type.String({ description: "Exact revision from the current plan snapshot." }),
  operations: Type.Array(operation, { minItems: 1, maxItems: 24 }),
});

export function updatePlan(draft: LeadDraft, operations: Static<typeof operation>[]) {
  const tasks = [...draft.tasks];
  const touched = new Set<string>();
  const indexOf = (key: string) => {
    const index = tasks.findIndex((task) => task.key === key);
    if (index < 0) {
      throw new Error(`No task named ${key} in this plan update`);
    }

    return index;
  };
  for (const item of operations) {
    if (item.op === "add") {
      const { task } = item;
      if (tasks.some(({ key }) => key === task.key)) {
        throw new Error(`Task ${task.key} already exists`);
      }

      const index = item.after === null ? 0 : indexOf(item.after) + 1;
      tasks.splice(index, 0, {
        ...task,
        blockedBy: task.blockedBy ?? [],
        requirements: task.requirements ?? [],
        owns: task.owns ?? [],
      });
      touched.add(task.key);
      continue;
    }

    const index = indexOf(item.key);
    const task = tasks[index];
    if (task === undefined) {
      throw new Error(`No task named ${item.key} in this plan update`);
    }

    switch (item.op) {
      case "amend":
        tasks[index] = { ...task, ...item.changes };
        break;
      case "remove":
        tasks.splice(index, 1);
        break;
      case "move":
        tasks.splice(index, 1);
        tasks.splice(item.after === null ? 0 : indexOf(item.after) + 1, 0, task);
        break;
    }
    touched.add(task.key);
  }
  return { draft: draftSchema.parse({ ...draft, tasks }), touched: [...touched] };
}
