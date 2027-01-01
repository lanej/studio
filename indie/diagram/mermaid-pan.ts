import type { PhotonImage } from "@silvia-odwyer/photon-node";
import { createRequire } from "node:module";
import { selectorText } from "@lanej/pi-components";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { getCellDimensions, Image, Text, truncateToWidth } from "@earendil-works/pi-tui";
import {
  matchesPaneKey,
  paneKeyHint,
  paneKeyPair,
  type PaneKeybindings,
} from "../components/pane-keybindings.ts";
import { attachedPaneHeight } from "../components/floating-pane.ts";
import { readablePlacement } from "./mermaid-layout.ts";
import type { RasterPreview } from "./mermaid-tool.ts";

// Avoid loading the WASM image codec on startup or in headless sessions.
const requirePhoton: (
  id: "@silvia-odwyer/photon-node",
) => typeof import("@silvia-odwyer/photon-node") = createRequire(import.meta.url);

/** An attached, focused inspection surface; only the visible tile is transmitted. */
export class MermaidPanView {
  readonly capturesViewportInput = true;
  private x = 0;
  private y = 0;
  private maxX = 0;
  private maxY = 0;
  private pageX = 1;
  private pageY = 1;
  private canvas: PhotonImage | undefined;
  private canvasKey = "";
  private image: Image | undefined;
  private imageKey = "";
  constructor(
    private variant: RasterPreview | undefined,
    private title: string,
    private svgPath: string,
    private ratio: number,
    private keys: PaneKeybindings["diagram"],
    private theme: Theme,
    private rows: () => number,
    private redraw: () => void,
    private close: () => void,
  ) {}
  invalidate() {
    this.image?.invalidate();
  }
  dispose() {
    this.canvas?.free();
    this.canvas = undefined;
  }
  render(width: number): string[] {
    const heading = truncateToWidth(this.theme.bold(this.title), width);
    const hint = this.theme.fg(
      "muted",
      [
        paneKeyPair(this.keys.up, this.keys.down) +
          " " +
          paneKeyPair(this.leftKeys, this.rightKeys) +
          " pan",
        paneKeyHint(this.keys.close, "close"),
      ].join(" · "),
    );
    const height = attachedPaneHeight(this.rows());
    const cell = getCellDimensions();
    const available = Math.max(1, width - 2);
    const placement =
      this.variant &&
      readablePlacement(this.variant, {
        widthPx: available * cell.widthPx,
        heightPx: Math.max(1, height - 3) * cell.heightPx,
        cellWidthPx: cell.widthPx,
        cellHeightPx: cell.heightPx,
        minLabelCellRatio: this.ratio,
      });
    const fallback = (reason: string) =>
      new Text(
        [heading, reason, selectorText(this.svgPath), paneKeyHint(this.keys.close, "close")].join(
          "\n",
        ),
        0,
        0,
      )
        .render(width)
        .slice(0, height);
    if (!placement || !this.variant) {
      return fallback("The saved raster cannot meet the label minimum. Open the SVG at full size.");
    }

    if (height < 4 || width < 5) {
      return fallback("Enlarge the pane to inspect the diagram.");
    }

    const fullWidth = placement.columns * cell.widthPx;
    const fullHeight = placement.rows * cell.heightPx;
    if (fullWidth * fullHeight > 16_000_000) {
      return fallback("This canvas exceeds the terminal image budget. Open the SVG at full size.");
    }

    const { PhotonImage, crop, resize, SamplingFilter } = requirePhoton(
      "@silvia-odwyer/photon-node",
    );
    this.pageX = Math.min(available, placement.columns);
    this.pageY = Math.min(height - 3, placement.rows);
    this.maxX = placement.columns - this.pageX;
    this.maxY = placement.rows - this.pageY;
    this.x = Math.min(this.x, this.maxX);
    this.y = Math.min(this.y, this.maxY);
    const canvasKey = `${String(fullWidth)}:${String(fullHeight)}`;
    const imageKey = `${canvasKey}:${String(cell.widthPx)}:${String(cell.heightPx)}:${String(this.x)}:${String(this.y)}:${String(this.pageX)}:${String(this.pageY)}`;
    if (!this.canvas || this.canvasKey !== canvasKey) {
      this.dispose();
      const source = PhotonImage.new_from_byteslice(Buffer.from(this.variant.data, "base64"));
      try {
        this.canvas = resize(source, fullWidth, fullHeight, SamplingFilter.Lanczos3);
      } finally {
        source.free();
      }
      this.canvasKey = canvasKey;
      this.image = undefined;
    }

    if (!this.image || this.imageKey !== imageKey) {
      const tile = crop(
        this.canvas,
        this.x * cell.widthPx,
        this.y * cell.heightPx,
        (this.x + this.pageX) * cell.widthPx,
        (this.y + this.pageY) * cell.heightPx,
      );
      try {
        this.image = new Image(
          Buffer.from(tile.get_bytes()).toString("base64"),
          "image/png",
          { fallbackColor: (text) => this.theme.fg("muted", text) },
          { maxWidthCells: this.pageX, maxHeightCells: this.pageY },
        );
      } finally {
        tile.free();
      }
      this.imageKey = imageKey;
    }

    const cols = `${String(this.x + 1)}–${String(this.x + this.pageX)}/${String(placement.columns)}`;
    const rows = `${String(this.y + 1)}–${String(this.y + this.pageY)}/${String(placement.rows)}`;
    const location = this.theme.fg(
      "muted",
      width >= 45 ? `Columns ${cols} · Rows ${rows}` : `C${cols} R${rows}`,
    );

    return [
      heading,
      truncateToWidth(location, width),
      ...this.image.render(width),
      truncateToWidth(hint, width),
    ];
  }
  private get leftKeys() {
    return this.keys.back.filter((key) => !this.keys.close.includes(key));
  }
  private get rightKeys(): PaneKeybindings["diagram"]["inspect"] {
    const keys = this.keys.inspect.filter((key) => !this.keys.close.includes(key));
    return keys.includes("right") ? ["right", ...keys.filter((key) => key !== "right")] : keys;
  }
  handleInput(input: string) {
    if (matchesPaneKey(input, this.keys.close)) {
      this.close();
      return;
    }

    if (matchesPaneKey(input, this.leftKeys)) {
      this.x = Math.max(0, this.x - Math.max(1, Math.floor(this.pageX / 2)));
    } else if (matchesPaneKey(input, this.rightKeys)) {
      this.x = Math.min(this.maxX, this.x + Math.max(1, Math.floor(this.pageX / 2)));
    } else if (matchesPaneKey(input, this.keys.up)) {
      this.y = Math.max(0, this.y - Math.max(1, Math.floor(this.pageY / 2)));
    } else if (matchesPaneKey(input, this.keys.down)) {
      this.y = Math.min(this.maxY, this.y + Math.max(1, Math.floor(this.pageY / 2)));
    } else {
      return;
    }

    this.redraw();
  }
}
