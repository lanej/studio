export const edges = ["left", "right", "top", "bottom"] as const;

type Edge = (typeof edges)[number];

type Slot = "conversation" | number;

type Tab = {
  chatFocused?: boolean;
  slots?: Slot[];
  chat: Edge;
  share: number;
  id: number;
  panes: string[];
  selected: number;
  zoom: boolean;
};

export type Workspace = {
  nextId: number;
  revision: number;
  tabs: Tab[];
  active: number;
  hidden: boolean;
};

export const initial = (id: string): Workspace => ({
  nextId: 2,
  revision: 0,
  active: 0,
  hidden: false,
  tabs: [{ chat: "left", share: 48, id: 1, panes: [id], selected: 0, zoom: false }],
});

function item<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) {
    throw new Error("Unknown workspace position.");
  }

  return value;
}

export const current = (state: Workspace) => item(state.tabs, state.active);
export const selected = (tab: Tab) => item(tab.panes, tab.selected);
export const operations = [
  "focus",
  "move",
  "exchange_next",
  "arrange",
  "swap",
  "exchange",
  "inspect",
  "show",
  "split",
  "above",
  "below",
  "close_pane",
  "zoom",
  "new_tab",
  "select_tab",
  "close_tab",
] as const;

export type Action = {
  op: (typeof operations)[number] | "resume_chart" | "toggle_visibility";
  fromEditor?: boolean;
  metric?: string;
  tab?: number;
  chat?: Edge;
  chartPercent?: number;
  direction?: Edge;
};

export function requireRevision(state: Workspace, expected: number) {
  if (expected !== state.revision) {
    throw new Error(
      `Workspace changed. Revision ${String(state.revision)}, tab ${String(current(state).id)}, selected ${selected(current(state))}. Inspect before retrying.`,
    );
  }
}

export function change(state: Workspace, action: Action, expected: number): Workspace {
  if (action.op === "inspect") {
    return state;
  }

  requireRevision(state, expected);

  const next = structuredClone(state);
  const tab = current(next);
  next.revision++;
  switch (action.op) {
    case "resume_chart":
      tab.chatFocused = false;
      break;
    case "focus":
    case "move":
    case "exchange_next": {
      const from = action.fromEditor === true ? "conversation" : focused(tab);
      const tree = layout(tab);
      let to: Slot | undefined;
      if (action.op === "exchange_next") {
        to = nextWindow(tree, from);
      } else if (action.direction !== undefined) {
        to = neighbor(tree, from, action.direction, tab.selected);
      } else {
        throw new Error("Choose a direction.");
      }

      if (to === undefined) {
        return state;
      }

      tab.chatFocused = from === "conversation";
      if (action.op === "focus") {
        tab.chatFocused = to === "conversation";
        if (to !== "conversation") {
          tab.selected = to;
        }
      } else {
        if (tab.zoom) {
          throw new Error("Unzoom before moving a pane.");
        }

        const slots = tab.slots ?? ["conversation", ...tab.panes.keys()];
        tab.slots = slots.map((slot) => swapSlot(slot, from, to));
      }

      break;
    }
    case "arrange": {
      if (action.chat === undefined && action.chartPercent === undefined) {
        throw new Error("Choose a conversation edge or chart percentage.");
      }

      if (
        action.chartPercent !== undefined &&
        (!Number.isInteger(action.chartPercent) ||
          action.chartPercent < 30 ||
          action.chartPercent > 75)
      ) {
        throw new Error("Charts can occupy 30–75 percent.");
      }

      if (action.chat !== undefined) {
        tab.chat = action.chat;
        delete tab.slots;
      }

      tab.share = action.chartPercent ?? tab.share;
      break;
    }
    case "exchange": {
      if (tab.zoom) {
        throw new Error("Unzoom before exchanging windows.");
      }

      const slots = tab.slots ?? ["conversation", ...tab.panes.keys()];
      tab.slots = slots.map((slot) => swapSlot(slot, "conversation", tab.selected));
      break;
    }
    case "swap":
      if (tab.panes.length < 2) {
        throw new Error("Split first.");
      }

      tab.panes.reverse();
      tab.selected = 1 - tab.selected;
      break;
    case "show":
      if (action.metric === undefined) {
        throw new Error("Choose a buffer.");
      }

      tab.panes[tab.selected] = action.metric;
      break;
    case "split":
      if (tab.panes.length > 1) {
        throw new Error("Already split. Select a pane instead.");
      }

      tab.slots?.push(1);
      tab.zoom = false;
      tab.panes.push(action.metric ?? selected(tab));
      tab.chatFocused = false;
      tab.selected = 1;
      break;
    case "above":
    case "below": {
      if (tab.panes.length < 2) {
        throw new Error("Only one pane.");
      }

      tab.chatFocused = false;
      const charts = order(layout({ ...tab, zoom: false })).filter(
        (slot) => slot !== "conversation",
      );
      tab.selected = item(charts, action.op === "above" ? 0 : 1);
      break;
    }
    case "zoom":
      if (tab.panes.length < 2) {
        throw new Error("Split first.");
      }

      tab.zoom = !tab.zoom;
      break;
    case "close_pane":
      if (tab.panes.length < 2) {
        throw new Error("Keep one pane per tab.");
      }

      delete tab.slots;
      tab.panes.splice(tab.selected, 1);
      tab.selected = 0;
      tab.zoom = false;
      break;
    case "new_tab":
      if (next.tabs.length >= 6) {
        throw new Error("Six tabs already open.");
      }

      next.active = next.tabs.length;
      next.tabs.push({
        chat: tab.chat,
        share: tab.share,
        id: next.nextId++,
        panes: [action.metric ?? selected(tab)],
        selected: 0,
        zoom: false,
      });
      break;
    case "select_tab":
      next.active = next.tabs.findIndex((t) => t.id === action.tab);
      if (next.active < 0) {
        throw new Error("Unknown tab ID.");
      }

      break;
    case "close_tab":
      if (next.tabs.length === 1) {
        throw new Error("Keep one tab.");
      }

      next.tabs.splice(next.active, 1);
      next.active = Math.min(next.active, next.tabs.length - 1);
      break;
    case "toggle_visibility":
      next.hidden = !next.hidden;
      break;
  }
  return next;
}

export function describe(state: Workspace) {
  return {
    revision: state.revision,
    hidden: state.hidden,
    activeTab: current(state).id,
    selectedBuffer: selected(current(state)),
    tabs: state.tabs.map((t, index) => ({
      position: index + 1,
      id: t.id,
      layout: layout(t),
      selected: t.selected + 1,
      focused: t.chatFocused === true ? "conversation" : t.selected + 1,
      zoom: t.zoom,
    })),
  };
}

export function binding(
  keys: string,
  state: Workspace,
  ids: readonly string[],
): Action | undefined {
  const tabs = state.tabs;
  const tab = current(state);
  switch (keys) {
    case "ctrl-wx":
      return { op: "exchange_next" };
    case "h":
    case "j":
    case "k":
    case "l":
    case "H":
    case "J":
    case "K":
    case "L": {
      const key = keys.toLowerCase();
      const direction = new Map<string, Edge>([
        ["h", "left"],
        ["j", "bottom"],
        ["k", "top"],
        ["l", "right"],
      ]).get(key);
      if (direction === undefined) {
        return;
      }

      return { op: keys === key ? "focus" : "move", direction };
    }
    case "+":
      return { op: "arrange", chartPercent: Math.min(75, tab.share + 5) };
    case "-":
      return { op: "arrange", chartPercent: Math.max(30, tab.share - 5) };
    case ",bo":
    case ",bi":
    case "s": {
      const index = ids.indexOf(selected(tab));
      const metric = ids[(index + (keys === ",bo" ? -1 : 1) + ids.length) % ids.length];
      if (metric === undefined) {
        return;
      }

      return { op: keys === "s" ? "split" : "show", metric };
    }
    case "q":
      return { op: "close_pane" };
    case "z":
      return { op: "zoom" };
    case "tc":
      return { op: "new_tab" };
    case "tx":
      return { op: "close_tab" };
    case "tn":
    case "tp":
      return {
        op: "select_tab",
        tab: item(tabs, (state.active + (keys === "tn" ? 1 : -1) + tabs.length) % tabs.length).id,
      };
    default: {
      const metric = /^,bb[1-9]$/u.test(keys) && ids[Number(keys[3]) - 1];
      if (typeof metric === "string") {
        return { op: "show", metric };
      }

      const target = /^t[1-6]$/.test(keys) && tabs[Number(keys[1]) - 1];
      if (target !== false && target !== undefined) {
        return { op: "select_tab", tab: target.id };
      }

      return undefined;
    }
  }
}

export type Tree =
  | "conversation"
  | { pane: number; metric: string }
  | { axis: "rows" | "columns"; firstPercent: number; first: Tree; second: Tree };

export function layout(tab: Tab): Tree {
  const vertical = tab.chat === "top" || tab.chat === "bottom";
  const chatFirst = tab.chat === "left" || tab.chat === "top";
  const leaf = (index: number) => ({ pane: index + 1, metric: item(tab.panes, index) });
  const slots = tab.zoom ? undefined : tab.slots;
  const windowAt = (n: number): Tree => {
    const id = slots?.[n] ?? (n === 0 ? "conversation" : n - 1);
    return id === "conversation" ? id : leaf(id);
  };
  let charts: Tree;
  if (tab.zoom) {
    charts = leaf(tab.selected);
  } else if (tab.panes.length === 1) {
    charts = windowAt(1);
  } else {
    charts = {
      axis: vertical ? "columns" : "rows",
      firstPercent: 50,
      first: windowAt(1),
      second: windowAt(2),
    };
  }

  return {
    axis: vertical ? "rows" : "columns",
    firstPercent: chatFirst ? 100 - tab.share : tab.share,
    first: chatFirst ? windowAt(0) : charts,
    second: chatFirst ? charts : windowAt(0),
  };
}

function swapSlot(slot: Slot, from: Slot, to: Slot): Slot {
  if (slot === from) {
    return to;
  }

  return slot === to ? from : slot;
}

function focused(tab: Tab): Slot {
  return tab.chatFocused === true ? "conversation" : tab.selected;
}

function contains(tree: Tree, slot: Slot): boolean {
  if (tree === "conversation") {
    return slot === tree;
  }

  if ("pane" in tree) {
    return tree.pane === Number(slot) + 1;
  }

  return contains(tree.first, slot) || contains(tree.second, slot);
}

// Cross the nearest split on the requested axis. When chat spans two charts, return to the last selection.
function neighbor(tree: Tree, from: Slot, direction: Edge, preferred: number): Slot | undefined {
  if (tree === "conversation" || "pane" in tree) {
    return;
  }

  const first = contains(tree.first, from);
  const within = neighbor(first ? tree.first : tree.second, from, direction, preferred);
  if (within !== undefined) {
    return within;
  }

  const forward = direction === "bottom" || direction === "right";
  const axis = direction === "top" || direction === "bottom" ? "rows" : "columns";
  if (tree.axis !== axis || first !== forward) {
    return;
  }

  const target = first ? tree.second : tree.first;
  if (contains(target, preferred)) {
    return preferred;
  }

  if (contains(target, "conversation")) {
    return "conversation";
  }

  return contains(target, 0) ? 0 : 1;
}

function order(node: Tree): Slot[] {
  if (node === "conversation") {
    return [node];
  }

  if ("pane" in node) {
    return [node.pane - 1];
  }

  return [...order(node.first), ...order(node.second)];
}

function nextWindow(tree: Tree, from: Slot): Slot | undefined {
  const windows = order(tree);
  const index = windows.indexOf(from);
  return windows[index + 1] ?? windows[index - 1];
}
