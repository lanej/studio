import type { KeyId } from "@earendil-works/pi-tui";
import { z } from "zod";

// Pi exports the KeyId type, but its configuration parser is private. Keep this
// grammar independent of its TUI runtime so Studio's CLI can read the same file.
const modifiers = ["ctrl", "shift", "alt", "super"] as const;
const specialKeys = [
  "escape",
  "enter",
  "tab",
  "space",
  "backspace",
  "delete",
  "insert",
  "clear",
  "home",
  "end",
  "pageUp",
  "pageDown",
  "up",
  "down",
  "left",
  "right",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
] as const satisfies readonly KeyId[];
const baseKeys = new Map<string, string>(specialKeys.map((key) => [key.toLowerCase(), key]));
baseKeys.set("return", "enter");
baseKeys.set("esc", "escape");
const printable = /^[!-~]$/u;

function canonicalKey(value: string): string {
  const lower = value.trim().toLowerCase();
  const prefix = /^(?:(?:ctrl|shift|alt|super)\+)*/u.exec(lower)?.[0] ?? "";
  const parts = prefix.split("+");
  // Preserve repeats so the grammar rejects duplicate modifiers.
  const sorted = modifiers.flatMap((modifier) => parts.filter((part) => part === modifier));
  const base = lower.slice(prefix.length);
  return [...sorted, baseKeys.get(base) ?? base].join("+");
}

const keySchema = z
  .string()
  .transform(canonicalKey)
  .pipe(
    z.custom<KeyId>((value) => {
      if (typeof value !== "string") {
        return false;
      }

      const base = value.replace(/^(?:ctrl\+)?(?:shift\+)?(?:alt\+)?(?:super\+)?/u, "");
      // Pi only matches Escape without modifiers, even with CSI-u reporting.
      if (base === "escape" && value !== base) {
        return false;
      }

      return baseKeys.has(base.toLowerCase()) || (printable.test(base) && base !== '"');
    }, "Invalid Pi key identifier"),
  );

const keyList = z
  .union([keySchema, z.array(keySchema)])
  .transform((value) => [...new Set(typeof value === "string" ? [value] : value)]);

function binding(...defaults: KeyId[]) {
  return keyList.default(() => [...defaults]);
}

function exitBinding(...defaults: KeyId[]) {
  return binding(...defaults).refine(
    (keys) => keys.length > 0,
    "Keep at least one key to leave the focused view",
  );
}

function pageDefaults(
  group: { pageUp?: KeyId[] | undefined; pageDown?: KeyId[] | undefined },
  up: KeyId,
  down: KeyId,
  occupied: KeyId[] = [],
) {
  return {
    pageUp:
      group.pageUp ?? (occupied.includes(up) || group.pageDown?.includes(up) === true ? [] : [up]),
    pageDown:
      group.pageDown ??
      (occupied.includes(down) || group.pageUp?.includes(down) === true ? [] : [down]),
  };
}

const navigation = {
  up: binding("up", "k"),
  down: binding("down", "j"),
  pageUp: binding("ctrl+u"),
  pageDown: binding("ctrl+d"),
};
const jump = { first: binding("home"), last: binding("end") };
const defaultWorkspaceToggle = "alt+m";
const ambiguousWorkspaceKeys = new Set<KeyId>([
  "ctrl+h",
  "ctrl+i",
  "ctrl+j",
  "ctrl+m",
  "ctrl+[",
  "ctrl+backspace",
  "ctrl+alt+h",
  "ctrl+alt+m",
  "ctrl+alt+[",
]);

const paneGroups = z
  .strictObject({
    lead: z
      .strictObject({
        openPicker: binding(),
        openWorkers: binding(),
        openAgents: binding(),
        openTasks: binding(),
        toggleStatus: binding(),
      })
      .prefault({}),
    picker: z
      .strictObject({
        workers: binding("w"),
        tasks: binding("t"),
        status: binding("s"),
      })
      .prefault({}),
    pane: z
      .strictObject({
        up: binding("up", "k"),
        down: binding("down", "j"),
        activate: binding("enter"),
        close: binding("escape", "ctrl+c"),
        pageUp: keyList.optional(),
        pageDown: keyList.optional(),
        focusWorker: binding("right"),
      })
      .prefault({}),
    tasks: z
      .strictObject({
        back: binding("left"),
        refresh: binding("r"),
        nextLink: binding("tab"),
        previousLink: binding("shift+tab"),
        quit: binding("q"),
      })
      .prefault({}),
    diagram: z
      .strictObject({
        ...navigation,
        ...jump,
        inspect: binding("enter", "right", "l"),
        choose: binding("enter"),
        back: binding("escape", "left", "h"),
        close: exitBinding("escape", "ctrl+c"),
        zoom: binding("tab", "shift+tab"),
        list: keyList.optional(),
      })
      .prefault({}),
    plan: z
      .strictObject({
        ...navigation,
        ...jump,
        inspect: binding("enter"),
        toggleDone: keyList.optional(),
        back: binding("escape", "left", "h"),
        close: exitBinding("escape", "ctrl+c"),
      })
      .prefault({}),
    handoff: z
      .strictObject({
        ...navigation,
        activate: binding("enter"),
        back: binding("left"),
        close: exitBinding("escape", "ctrl+c"),
      })
      .prefault({}),
    workspace: z
      .strictObject({
        toggle: keyList
          .refine(
            (keys) =>
              keys.every((key) => /(?:^|\+)(?:(?:ctrl|alt|super)\+|f(?:[1-9]|1[0-2])$)/u.test(key)),
            "Use a chord or function key to keep the conversation draft editable",
          )
          .refine(
            (keys) => keys.every((key) => !ambiguousWorkspaceKeys.has(key)),
            "Use a shortcut that legacy terminals can distinguish from Enter, Tab, Escape, and Backspace",
          )
          .optional(),
      })
      .prefault({}),
    agents: z
      .strictObject({
        up: binding("up"),
        down: binding("down"),
        pageUp: binding("pageUp"),
        pageDown: binding("pageDown"),
        ...jump,
        next: binding("tab"),
        previous: binding("shift+tab"),
        close: exitBinding("escape", "ctrl+c"),
      })
      .prefault({}),
    runtimeStatus: z
      .strictObject({
        ...navigation,
        ...jump,
        activate: binding("enter"),
        switchColumn: binding("tab", "shift+tab", "left", "right", "h", "l"),
        back: binding("escape", "h", "left"),
        close: exitBinding("escape", "ctrl+c", "q"),
        help: binding("?"),
        refresh: binding("r"),
        workerPane: binding("o"),
        workerView: binding("v"),
      })
      .prefault({}),
    runtimeTask: z
      .strictObject({
        ...navigation,
        ...jump,
        back: exitBinding("escape"),
        refresh: binding("r"),
        openLead: binding("l"),
        nextTab: binding("tab"),
        previousTab: binding("shift+tab"),
        editTask: binding("e"),
        closeTask: binding("c"),
        deleteTask: binding("d"),
      })
      .prefault({}),
    supervision: z
      .strictObject({
        up: binding("up", "k"),
        down: binding("down", "j"),
        refresh: binding("r"),
        close: exitBinding("escape", "ctrl+c"),
      })
      .prefault({}),
    history: z
      .strictObject({
        previous: binding("ctrl+p"),
        next: binding("ctrl+n"),
        togglePreview: binding("ctrl+/", "ctrl+_"),
        scrollUp: binding("ctrl+k"),
        scrollDown: binding("ctrl+j"),
        panLeft: binding("alt+left"),
        panRight: binding("alt+right"),
      })
      .prefault({}),
    decision: z
      .strictObject({
        pageUp: keyList.optional(),
        pageDown: keyList.optional(),
      })
      .prefault({}),
  })
  .prefault({})
  .transform((bindings) => {
    const { pane, lead, picker, decision, workspace, plan, handoff } = bindings;
    const workspaceToggleTaken = [lead, decision, plan, handoff].some((group) =>
      Object.values(group).some(
        (keys: KeyId[] | undefined) => keys?.includes(defaultWorkspaceToggle) === true,
      ),
    );
    const { list, ...diagram } = bindings.diagram;
    const { toggleDone, ...planKeys } = plan;

    return {
      ...bindings,
      workspace: {
        toggle: workspace.toggle ?? (workspaceToggleTaken ? [] : [defaultWorkspaceToggle]),
      },
      // Keep existing shortcuts that already use the new list key.
      diagram: {
        ...diagram,
        list: list ?? (Object.values(diagram).flat().includes("v") ? [] : ["v" as const]),
      },
      plan: {
        ...planKeys,
        toggleDone:
          toggleDone ??
          (Object.values(planKeys).flat().includes("space") ? [] : ["space" as const]),
      },
      pane: {
        ...pane,
        ...pageDefaults(pane, "ctrl+u", "ctrl+d", [
          ...pane.up,
          ...pane.down,
          ...pane.activate,
          ...pane.close,
          ...pane.focusWorker,
          ...Object.values(picker).flat(),
          ...lead.openPicker,
        ]),
      },
      decision: pageDefaults(decision, "ctrl+alt+u", "ctrl+alt+d"),
    };
  });

export type PaneKeybindings = z.output<typeof paneGroups>;

export const paneKeybindingsSchema = paneGroups.superRefine((bindings, ctx) => {
  const { lead, picker, pane, tasks, decision } = bindings;
  const claims = new Map<string, string>();
  const reported = new Set<string>();

  function check(group: keyof PaneKeybindings, actions: Record<string, KeyId[]>) {
    for (const [action, keys] of Object.entries(actions)) {
      const name = `${group}.${action}`;
      for (const key of keys) {
        const previous = claims.get(key);
        if (previous === undefined) {
          claims.set(key, name);
          continue;
        }

        // These controls all dismiss the focused picker or browser.
        if (previous === "pane.close" && (name === "lead.openPicker" || name === "tasks.quit")) {
          continue;
        }

        const conflict = `${name} conflicts with ${previous} on ${key}`;
        if (reported.has(conflict)) {
          continue;
        }

        reported.add(conflict);
        ctx.addIssue({
          code: "custom",
          path: [group, action],
          message: conflict,
        });
      }
    }
  }

  check("lead", lead);
  check("workspace", bindings.workspace);
  claims.clear();
  check("pane", pane); // Worker inspector uses every shared action.
  claims.clear();
  const { focusWorker, pageUp, pageDown, ...navigation } = pane;
  check("pane", { ...navigation, pageUp, pageDown });
  check("picker", picker);
  check("lead", { openPicker: lead.openPicker });
  claims.clear();
  check("pane", { ...navigation, focusWorker });
  check("tasks", tasks);
  claims.clear();
  check("decision", decision);
  check("workspace", bindings.workspace);
  const { diagram, plan, handoff, runtimeStatus } = bindings;
  const { inspect, choose, back, close, ...diagramNavigation } = diagram;
  claims.clear();
  check("diagram", {
    ...diagramNavigation,
    choose,
    inspect: inspect.filter((key) => !choose.includes(key)),
    close,
  });
  claims.clear();
  check("diagram", {
    ...diagramNavigation,
    choose,
    back,
    inspect: inspect.filter((key) => !choose.includes(key)),
    close: close.filter((key) => !back.includes(key)),
  });
  const { back: planBack, close: planClose, inspect: planInspect, ...planNavigation } = plan;
  claims.clear();
  check("plan", { ...planNavigation, inspect: planInspect, close: planClose });
  check("workspace", bindings.workspace);
  claims.clear();
  check("plan", {
    ...planNavigation,
    back: planBack,
    close: planClose.filter((key) => !planBack.includes(key)),
  });
  check("workspace", bindings.workspace);
  claims.clear();
  check("handoff", handoff);
  check("workspace", bindings.workspace);
  const {
    back: runtimeBack,
    switchColumn,
    close: runtimeClose,
    ...runtimeNavigation
  } = runtimeStatus;
  claims.clear();
  check("runtimeStatus", { ...runtimeNavigation, switchColumn, close: runtimeClose });
  claims.clear();
  check("runtimeStatus", {
    ...runtimeNavigation,
    back: runtimeBack,
    close: runtimeClose.filter((key) => !runtimeBack.includes(key)),
  });
  claims.clear();
  check("runtimeTask", bindings.runtimeTask);
  claims.clear();
  check("supervision", bindings.supervision);
  claims.clear();
  check("history", bindings.history);
  claims.clear();
  check("agents", bindings.agents);
  for (const [action, keys] of Object.entries(bindings.history)) {
    if (keys.some((key) => /^(?:shift\+)?(?:[!-~]|space)$/u.test(key))) {
      ctx.addIssue({
        code: "custom",
        path: ["history", action],
        message: "Use a non-printing shortcut to keep the search query editable",
      });
    }
  }
  for (const [action, keys] of Object.entries(decision)) {
    if (keys.some((key) => /^(?:shift\+)?(?:[!-~]|space)$/u.test(key))) {
      ctx.addIssue({
        code: "custom",
        path: ["decision", action],
        message: "Use a non-printing shortcut to keep guidance editable",
      });
    }
  }
});

export const defaultPaneKeybindings = paneKeybindingsSchema.parse({});
