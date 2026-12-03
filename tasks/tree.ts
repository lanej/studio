import { parentId, type Task } from "./contracts.ts";

export interface TreeRow {
  task: Task;
  depth: number;
  branch?: {
    truncated: boolean;
    guides: string;
    endpoint: "├─ " | "└─ ";
  };
  warning?: string;
}

/** Dependency blockers never become containment edges. Cycles remain inspectable. */
export function taskTree(tasks: Task[]): TreeRow[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  if (byId.size !== tasks.length) throw new Error("Beads returned duplicate task identities");
  const children = new Map<string, Task[]>();
  for (const task of tasks) {
    const parent = parentId(task);
    if (parent !== undefined && byId.has(parent)) children.set(parent, [...(children.get(parent) ?? []), task]);
  }
  const rows: TreeRow[] = [];
  const seen = new Set<string>();
  const visit = (root: Task, warning?: string) => {
    const stack: (TreeRow & { guides: string; moreSiblings: boolean })[] = [
      {
        task: root,
        depth: 0,
        guides: "",
        moreSiblings: false,
        ...(warning === undefined ? {} : { warning }),
      },
    ];
    while (stack.length > 0) {
      const row = stack.pop();
      if (row === undefined || seen.has(row.task.id)) continue;
      const { task, depth, guides, moreSiblings, warning } = row;
      seen.add(task.id);
      rows.push({
        task,
        depth,
        ...(depth === 0
          ? {}
          : {
              branch: {
                truncated: depth > 5,
                guides,
                endpoint: moreSiblings ? "├─ " : "└─ ",
              },
            }),
        ...(warning === undefined ? {} : { warning }),
      });
      // Keep deep guides within the panel's width while retaining nearby ancestry.
      const childGuides = depth === 0 ? "" : `${guides}${moreSiblings ? "│  " : "   "}`.slice(-12);
      const directChildren = (children.get(task.id) ?? []).filter((child) => !seen.has(child.id)).reverse();
      for (const [index, child] of directChildren.entries())
        stack.push({
          task: child,
          depth: depth + 1,
          guides: childGuides,
          moreSiblings: index !== 0,
        });
    }
  };
  for (const task of tasks) {
    const parent = parentId(task);
    if (parent === undefined || !byId.has(parent))
      visit(task, parent !== undefined ? `Parent ${parent} is outside this result` : undefined);
  }
  for (const task of tasks) if (!seen.has(task.id)) visit(task, "Cyclic containment; inspect source tasks");
  return rows;
}
