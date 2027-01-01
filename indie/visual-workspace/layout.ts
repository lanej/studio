import {
  HStack,
  VStack,
  Image,
  isViewportTUI,
  getCapabilities,
  truncateToWidth,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import type { View } from "./buffers.ts";
import type { Tree } from "./workspace.ts";

type Controls = {
  header: string;
  footer: string;
  title: (index: number) => string;
  views: ReadonlyMap<string, View>;
  enabled: () => boolean;
  reservedColumns: (width: number) => number;
};

function component(value: unknown): value is Component {
  return (
    typeof value === "object" &&
    value !== null &&
    "render" in value &&
    typeof value.render === "function" &&
    "invalidate" in value &&
    typeof value.invalidate === "function"
  );
}

export function compose(tui: TUI, tree: Tree, controls: Controls) {
  if (!isViewportTUI(tui)) {
    return;
  }

  // Pi exposes a setter only. Reuse the live viewport so the editor and scroll position survive a move.
  const candidate: unknown = Reflect.get(tui, "layoutRoot");
  if (!component(candidate)) {
    return;
  }

  const conversation = candidate;
  const columns = () => tui.terminal.columns - controls.reservedColumns(tui.terminal.columns);
  const available = () =>
    columns() >= 108 &&
    tui.terminal.rows >= 22 &&
    getCapabilities().images !== null &&
    controls.enabled();
  const label = (text: string): Component => ({
    render: (width) => [truncateToWidth(text, width)],
    invalidate() {},
  });

  function build(node: Tree, rows: () => number, cols: () => number): Component {
    if (node === "conversation") {
      return conversation;
    }

    if ("axis" in node) {
      const vertical = node.axis === "rows";
      const size = vertical ? rows : cols;
      const first = () => {
        const total = size();
        const minChat = vertical ? 8 : 40;
        const requested = Math.round((total * node.firstPercent) / 100);
        if (node.first === "conversation") {
          return Math.max(minChat, requested);
        }

        if (node.second === "conversation") {
          return Math.min(total - minChat, requested);
        }

        return requested;
      };
      const remaining = () => size() - first();
      const a = build(node.first, vertical ? first : rows, vertical ? cols : first);
      const b = build(node.second, vertical ? remaining : rows, vertical ? cols : remaining);
      // Pi distributes grow weights sequentially. An explicit basis keeps equal halves equal on resize.
      return vertical ? new Rows(a, b, first) : new Columns(a, b, first);
    }

    const view = controls.views.get(node.metric);
    if (!view) {
      throw new Error("Unknown workspace buffer.");
    }

    let image: Image | undefined;
    let height = 0;

    return {
      invalidate() {
        image?.invalidate();
      },
      render(width) {
        const limit = Math.max(1, rows() - 1);
        if (height !== limit || !image) {
          height = limit;
          image = new Image(
            limit < 20 ? (view.short ?? view.png) : view.png,
            "image/png",
            { fallbackColor: (text) => text },
            { maxWidthCells: "auto", maxHeightCells: limit },
          );
        }

        return [truncateToWidth(controls.title(node.pane - 1), width), ...image.render(width)];
      },
    };
  }

  const layout = new VStack([
    { component: label(controls.header), basis: 1 },
    {
      component: build(tree, () => tui.terminal.rows - 2, columns),
      basis: 0,
      grow: 1,
    },
    { component: label(controls.footer), basis: 1 },
  ]);
  const root = new VStack([
    { component: layout, basis: 0, grow: 1, visible: available },
    { component: conversation, basis: 0, grow: 1, visible: () => !available() },
  ]);
  tui.setLayoutRoot(root);

  return {
    available,
    dispose() {
      if (Reflect.get(tui, "layoutRoot") === root) {
        tui.setLayoutRoot(conversation);
      }
    },
  };
}

class Rows extends VStack {
  constructor(a: Component, b: Component, size: () => number) {
    super([a, { component: b, basis: 0, grow: 1 }]);
    this.entries[0] = {
      component: a,
      get basis() {
        return size();
      },
    };
  }
}

class Columns extends HStack {
  constructor(a: Component, b: Component, size: () => number) {
    super([a, { component: b, basis: 0, grow: 1 }]);
    this.entries[0] = {
      component: a,
      get basis() {
        return size();
      },
    };
  }
}
