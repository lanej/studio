import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Image, visibleWidth } from "@earendil-works/pi-tui";
import type { StudioConfig } from "../config.ts";
import { leadStartupArt } from "./startup.ts";

const names = {
  producer: "Producer",
  publisher: "Publisher",
  copydesk: "Copydesk",
  stagehand: "Stagehand",
} as const;

export type StudioPiece = keyof typeof names;

export function enabledStudioPieces(config: StudioConfig): StudioPiece[] {
  const { neovim, zellij, publisher, worktrees } = config.integrations;
  const pieces: StudioPiece[] = [];
  if (config.runtime.enabled) {
    pieces.push("producer");
  }

  if (publisher.enabled) {
    pieces.push("publisher");
  }

  if (neovim.enabled && zellij.enabled) {
    pieces.push("copydesk");
  }

  if (worktrees.enabled) {
    pieces.push("stagehand");
  }

  return pieces;
}

// Load the image codec only when a graphics-capable terminal first requests the expanded artwork.
const requirePhoton: (
  id: "@silvia-odwyer/photon-node",
) => typeof import("@silvia-odwyer/photon-node") = createRequire(import.meta.url);

function companionGrid(pieces: readonly StudioPiece[]): StudioPiece[][] {
  const columns = pieces.length > 2 ? 2 : 1;
  const rows: StudioPiece[][] = [];
  for (let i = 0; i < pieces.length; i += columns) {
    rows.push(pieces.slice(i, i + columns));
  }
  return rows;
}

function textLayout(grid: StudioPiece[][]): string[] {
  const lines = leadStartupArt()
    .regular.split("\n")
    .map((line) => ` ${line}`);
  const gridStart = Math.max(...lines.map(visibleWidth)) + 4;
  const firstColumn = Math.max(
    ...grid.map(([piece]) => (piece === undefined ? 0 : names[piece].length)),
  );
  const firstRow = Math.floor((lines.length - (1 + 3 * (grid.length - 1))) / 2);
  for (const [index, row] of grid.entries()) {
    const y = firstRow + index * 3;
    const hero = lines[y] ?? "";
    const labels = row.map((piece, col) =>
      col < row.length - 1 ? names[piece].padEnd(firstColumn + 4) : names[piece],
    );
    lines[y] = hero + " ".repeat(gridStart - visibleWidth(hero)) + labels.join("");
  }
  return lines;
}

function graphicLayout(grid: StudioPiece[][]) {
  const { PhotonImage } = requirePhoton("@silvia-odwyer/photon-node");

  function readTile(path: string) {
    const image = PhotonImage.new_from_byteslice(readFileSync(new URL(path, import.meta.url)));
    try {
      return {
        width: image.get_width(),
        height: image.get_height(),
        pixels: image.get_raw_pixels(),
      };
    } finally {
      image.free();
    }
  }

  const hero = readTile("../resources/studio-startup.png");
  const rows = grid.map((row) => row.map((piece) => readTile(`../resources/startup/${piece}.png`)));
  const columnWidths = Array.from({ length: grid[0]?.length ?? 0 }, (_, index) =>
    Math.max(...rows.map((row) => row[index]?.width ?? 0)),
  );
  // Dimensions refer to the high-density source artwork. Each cell keeps the original tile pixels.
  const gridLeft = hero.width + 84;
  const columnGap = 56;
  const rowGap = 40;
  const rowHeight = Math.max(...rows.flat().map((tile) => tile.height));
  const gridHeight = rows.length * rowHeight + (rows.length - 1) * rowGap;
  const width =
    gridLeft +
    columnWidths.reduce((sum, value) => sum + value, 0) +
    (columnWidths.length - 1) * columnGap;
  const height = Math.max(hero.height, gridHeight);
  const pixels = new Uint8Array(width * height * 4);

  function place(tile: ReturnType<typeof readTile>, x: number, y: number) {
    const stride = tile.width * 4;
    for (let row = 0; row < tile.height; row++) {
      pixels.set(
        tile.pixels.subarray(row * stride, (row + 1) * stride),
        ((y + row) * width + x) * 4,
      );
    }
  }

  place(hero, 0, Math.floor((height - hero.height) / 2));
  let y = Math.floor((height - gridHeight) / 2);
  for (const row of rows) {
    let x = gridLeft;
    for (const [col, tile] of row.entries()) {
      place(tile, x, y + Math.floor((rowHeight - tile.height) / 2));
      x += (columnWidths[col] ?? tile.width) + columnGap;
    }
    y += rowHeight + rowGap;
  }
  const image = new PhotonImage(pixels, width, height);
  try {
    return new Image(
      Buffer.from(image.get_bytes()).toString("base64"),
      "image/png",
      { fallbackColor: (value) => value },
      {
        // Match the standalone lockup's 40-column width at the same terminal cell size.
        maxWidthCells: Math.ceil((width / hero.width) * 40),
        maxHeightCells: 8,
        filename: ["Studio", ...grid.flat().map((piece) => names[piece])].join(", "),
      },
    );
  } finally {
    image.free();
  }
}

export function installStartupPieces(ui: ExtensionUIContext, config: StudioConfig) {
  if (!ui.setStartupLayout) {
    return;
  }

  const pieces = enabledStudioPieces(config);
  if (config.display.startup === "studio-only" || pieces.length === 0) {
    ui.setStartupLayout(undefined);
    return;
  }

  const grid = companionGrid(pieces);
  const text = textLayout(grid);
  let graphic: Image | null | undefined;
  ui.setStartupLayout({
    render(width, rows, images) {
      if (width < 72 || rows < 24) {
        return undefined;
      }

      if (images && graphic === undefined) {
        try {
          graphic = graphicLayout(grid);
        } catch {
          // A missing image still leaves the aperture and configured companions visible as text.
          graphic = null;
        }
      }

      return images && graphic ? graphic.render(width) : text;
    },
    invalidate() {
      graphic?.invalidate();
    },
  });
}
