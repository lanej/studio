import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Image } from "@earendil-works/pi-tui";
import type { StudioConfig } from "../config.ts";

const names = { producer: "Producer", publisher: "Publisher", copydesk: "Copydesk", stagehand: "Stagehand" } as const;
export type StudioPiece = keyof typeof names;

export function enabledStudioPieces(config: StudioConfig): StudioPiece[] {
  const { neovim, zellij, octo, worktrees } = config.integrations;
  const pieces: StudioPiece[] = [];
  if (config.runtime.enabled) pieces.push("producer");
  if (octo.enabled) pieces.push("publisher");
  if (neovim.enabled && zellij.enabled) pieces.push("copydesk");
  if (worktrees.enabled) pieces.push("stagehand");
  return pieces;
}

// Load the image codec only when a graphics-capable terminal first requests the expanded artwork.
const requirePhoton: (id: "@silvia-odwyer/photon-node") => typeof import("@silvia-odwyer/photon-node") = createRequire(
  import.meta.url,
);

function companionStrip(pieces: readonly StudioPiece[]) {
  const { PhotonImage } = requirePhoton("@silvia-odwyer/photon-node");
  const tiles = pieces.map((piece) => {
    const tile = PhotonImage.new_from_byteslice(
      readFileSync(new URL(`../resources/startup/${piece}.png`, import.meta.url)),
    );
    try {
      return { width: tile.get_width(), height: tile.get_height(), pixels: tile.get_raw_pixels() };
    } finally {
      tile.free();
    }
  });
  const gap = 45;
  const width = tiles.reduce((total, tile) => total + tile.width, gap * (tiles.length - 1));
  const height = Math.max(...tiles.map((tile) => tile.height));
  const pixels = new Uint8Array(width * height * 4);
  let x = 0;
  for (const tile of tiles) {
    const top = Math.floor((height - tile.height) / 2);
    const stride = tile.width * 4;
    for (let row = 0; row < tile.height; row++) {
      pixels.set(tile.pixels.subarray(row * stride, (row + 1) * stride), ((row + top) * width + x) * 4);
    }
    x += tile.width + gap;
  }
  const image = new PhotonImage(pixels, width, height);
  try {
    return new Image(
      Buffer.from(image.get_bytes()).toString("base64"),
      "image/png",
      { fallbackColor: (text) => text },
      {
        // Tiles are drawn at 3× the normal 9-pixel cell width. Use the same scale for every subset.
        maxWidthCells: Math.ceil(width / 27),
        maxHeightCells: 3,
        filename: pieces.map((piece) => names[piece]).join(", "),
      },
    );
  } finally {
    image.free();
  }
}

export function installStartupPieces(ui: ExtensionUIContext, config: StudioConfig) {
  if (!ui.setStartupDetails) return;
  const pieces = enabledStudioPieces(config);
  if (config.display.startup === "studio-only" || pieces.length === 0) {
    ui.setStartupDetails(undefined);
    return;
  }

  let strip: Image | null | undefined;
  ui.setStartupDetails({
    render(width, rows, images) {
      if (width < 72 || rows < 24) return [];
      const label = ui.theme.fg("muted", " Enabled");
      if (images && strip === undefined) {
        try {
          strip = companionStrip(pieces);
        } catch {
          // Keep the configured names visible if an installation has a missing or unreadable image.
          strip = null;
        }
      }
      if (images && strip) return [label, ...strip.render(width)];
      return [`${label}  ${pieces.map((piece) => names[piece]).join(" · ")}`];
    },
    invalidate() {
      strip?.invalidate();
    },
  });
}
