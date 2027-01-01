import { Terminal } from "@xterm/headless";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import type { CaptureTheme } from "./capture-theme.ts";

export interface TerminalCell {
  data: string;
  fg: string;
  bg: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  reverse: boolean;
  width: number;
  fgAnsi?: number;
  bgAnsi?: number;
}

interface PngOptions {
  firstRow?: number;
  lastRow?: number;
  firstColumn?: number;
  lastColumn?: number;
  cellWidth?: number;
  cellHeight?: number;
}

const emptyCell: TerminalCell = {
  data: " ",
  fg: "default",
  bg: "default",
  bold: false,
  italic: false,
  underline: false,
  strikethrough: false,
  reverse: false,
  width: 1,
};
const ansi = [
  "000000",
  "800000",
  "008000",
  "808000",
  "000080",
  "800080",
  "008080",
  "c0c0c0",
  "808080",
  "ff0000",
  "00ff00",
  "ffff00",
  "0000ff",
  "ff00ff",
  "00ffff",
  "ffffff",
];
const hex = (value: number) => value.toString(16).padStart(2, "0");

function color(index: number, isDefault: boolean, isRGB: boolean): string {
  if (isDefault) {
    return "default";
  }

  if (isRGB) {
    return index.toString(16).padStart(6, "0");
  }

  const named = ansi[index];
  if (named !== undefined) {
    return named;
  }

  if (index >= 232) {
    return hex(8 + (index - 232) * 10).repeat(3);
  }

  const cube = index - 16;

  return [Math.floor(cube / 36), Math.floor(cube / 6) % 6, cube % 6]
    .map((channel) => hex(channel === 0 ? 0 : 55 + channel * 40))
    .join("");
}

function oscColor(value: string): string | undefined {
  if (/^#[a-f\d]{6}$/iu.test(value)) {
    return value.toLowerCase();
  }

  const rgb = /^rgb:([a-f\d]{1,4})\/([a-f\d]{1,4})\/([a-f\d]{1,4})$/iu.exec(value);
  if (!rgb) {
    return undefined;
  }

  return `#${rgb
    .slice(1)
    .map((channel) => {
      const max = 16 ** channel.length - 1;
      return hex(Math.round((Number.parseInt(channel, 16) * 255) / max));
    })
    .join("")}`;
}

const escapeXml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/\p{Cc}/gu, "");

let svgReady: ReturnType<typeof initWasm> | undefined;

export function initializeCaptureSvg(): Promise<void> {
  svgReady ??= initWasm(
    Bun.file(new URL(import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm"))).arrayBuffer(),
  );
  return svgReady;
}

let renderer: ReturnType<typeof loadRenderer> | undefined;

async function loadRenderer() {
  const mac = process.platform === "darwin";
  const fontDirectory = join(homedir(), mac ? "Library/Fonts" : ".local/share/fonts");
  const readFonts = (paths: string[]) =>
    Promise.all(
      paths.map(async (path) => {
        const file = Bun.file(path);
        return (await file.exists()) ? await file.bytes() : undefined;
      }),
    );
  const [base, bundledSymbols, identities, nerd] = await Promise.all([
    readFonts(
      mac
        ? ["/System/Library/Fonts/Menlo.ttc", "/System/Library/Fonts/Apple Symbols.ttf"]
        : [
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Oblique.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-BoldOblique.ttf",
          ],
    ),
    Bun.file(new URL("./fixtures/symbols.ttf", import.meta.url)).bytes(),
    Bun.file(new URL("./fixtures/identity-glyphs.ttf", import.meta.url)).bytes(),
    readFonts([
      join(fontDirectory, "HackNerdFontMono-Regular.ttf"),
      join(fontDirectory, "HackNerdFontMono-Bold.ttf"),
    ]),
    initializeCaptureSvg(),
  ]);
  if (!base.some((font) => font !== undefined)) {
    throw new Error(
      "Install a monospace font for native acceptance captures (Menlo or DejaVu Sans Mono)",
    );
  }

  const available = [...base, bundledSymbols, identities, ...nerd].filter(
    (font) => font !== undefined,
  );

  return {
    fonts: available,
    family: mac ? "Menlo" : "DejaVu Sans Mono",
  };
}

export class TerminalScreen {
  readonly #terminal: Terminal;
  readonly #decoder = new TextDecoder();
  readonly #placed = new Map<number, Map<number, TerminalCell>>();
  #pending = Promise.resolve();

  readonly #paletteOverrides = new Map<number | "foreground" | "background", string>();

  constructor(
    columns: number,
    rows: number,
    private readonly theme?: CaptureTheme,
    reply?: (data: string) => void,
  ) {
    this.#terminal = new Terminal({ cols: columns, rows, scrollback: 0, allowProposedApi: true });
    if (theme === undefined || reply === undefined) {
      return;
    }

    const change = (target: number | "foreground" | "background", code: string, value: string) => {
      if (value === "?") {
        const rgb =
          this.#paletteOverrides.get(target) ??
          (typeof target === "number"
            ? (theme.ansiPalette[target] ?? `#${color(target, false, false)}`)
            : theme[target]);
        const red = rgb.slice(1, 3).repeat(2);
        const green = rgb.slice(3, 5).repeat(2);
        const blue = rgb.slice(5, 7).repeat(2);
        reply(`\x1b]${code};rgb:${red}/${green}/${blue}\x1b\\`);
        return;
      }

      const rgb = oscColor(value);
      if (rgb !== undefined) {
        this.#paletteOverrides.set(target, rgb);
      }
    };

    const { parser } = this.#terminal;
    parser.registerOscHandler(4, (data) => {
      const fields = data.split(";");
      for (let offset = 0; offset + 1 < fields.length; offset += 2) {
        const slot = fields[offset] ?? "";
        const index = Number(slot);
        const value = fields[offset + 1];
        if (/^\d{1,3}$/u.test(slot) && index < 256 && value !== undefined) {
          change(index, `4;${slot}`, value);
        }
      }
      return true;
    });
    for (const [code, target] of [
      [10, "foreground"],
      [11, "background"],
    ] as const) {
      parser.registerOscHandler(code, (data) => {
        change(target, String(code), data);
        return true;
      });
      parser.registerOscHandler(code + 100, () => {
        this.#paletteOverrides.delete(target);
        return true;
      });
    }
    parser.registerOscHandler(104, (data) => {
      for (const index of this.#paletteOverrides.keys()) {
        if (typeof index === "number" && (data === "" || data.split(";").includes(String(index)))) {
          this.#paletteOverrides.delete(index);
        }
      }
      return true;
    });
  }

  get columns(): number {
    return this.#terminal.cols;
  }

  get rows(): number {
    return this.#terminal.rows;
  }

  get cursor(): { x: number; y: number } {
    const { cursorX, cursorY } = this.#terminal.buffer.active;
    return { x: cursorX, y: cursorY };
  }

  feed(data: string | Uint8Array): Promise<void> {
    const text =
      typeof data === "string"
        ? this.#decoder.decode() + data
        : this.#decoder.decode(data, { stream: true });
    this.#pending = new Promise<void>((resolve) => {
      this.#terminal.write(text, resolve);
    });
    return this.#pending;
  }

  settled(): Promise<void> {
    return this.#pending;
  }

  resize(columns: number, rows: number): void {
    this.#placed.clear();
    this.#terminal.resize(columns, rows);
  }

  reset(): void {
    this.#decoder.decode();
    this.#placed.clear();
    this.#paletteOverrides.clear();
    this.#terminal.reset();
  }

  dispose(): void {
    this.#terminal.dispose();
  }

  get display(): string[] {
    const buffer = this.#terminal.buffer.active;

    return Array.from({ length: this.rows }, (_, row) => {
      if (!this.#placed.has(row)) {
        return (
          buffer.getLine(buffer.viewportY + row)?.translateToString() ?? " ".repeat(this.columns)
        );
      }

      return Array.from({ length: this.columns }, (_, column) => this.cell(row, column).data).join(
        "",
      );
    });
  }

  rowText(row: number, firstColumn = 0, lastColumn = this.columns): string {
    let text = "";
    for (
      let column = Math.max(0, firstColumn);
      column < Math.min(this.columns, lastColumn);
      column++
    ) {
      text += this.cell(row, column).data;
    }
    return text;
  }

  /** Find text as half-open cell ranges contained within the requested columns. */
  findText(
    row: number,
    text: string,
    firstColumn = 0,
    lastColumn = this.columns,
  ): [start: number, end: number][] {
    if (text.length === 0) {
      return [];
    }

    let content = "";
    const columns: number[] = [];
    for (
      let column = Math.max(0, firstColumn);
      column < Math.min(this.columns, lastColumn);
      column++
    ) {
      const data = this.cell(row, column).data;
      content += data;
      // String searches use UTF-16 units; every unit belongs to a native cell.
      for (let unit = 0; unit < data.length; unit++) {
        columns.push(column);
      }
    }
    const matches: [start: number, end: number][] = [];
    for (
      let offset = content.indexOf(text);
      offset !== -1;
      offset = content.indexOf(text, offset + 1)
    ) {
      const first = columns[offset];
      const last = columns[offset + text.length - 1];
      if (first === undefined || last === undefined) {
        continue;
      }

      const end = Math.min(this.columns, last + Math.max(1, this.cell(row, last).width));
      if (end <= lastColumn) {
        matches.push([first, end]);
      }
    }
    return matches;
  }

  cell(row: number, column: number): TerminalCell {
    const placed = this.#placed.get(row)?.get(column);
    if (placed !== undefined) {
      return placed;
    }

    const buffer = this.#terminal.buffer.active;
    const cell = buffer.getLine(buffer.viewportY + row)?.getCell(column);
    if (cell === undefined) {
      return emptyCell;
    }

    const width = cell.getWidth();
    const characters = cell.getChars();

    return {
      data: characters === "" && width !== 0 ? " " : characters,
      fg: color(cell.getFgColor(), cell.isFgDefault(), cell.isFgRGB()),
      bg: color(cell.getBgColor(), cell.isBgDefault(), cell.isBgRGB()),
      bold: cell.isBold() !== 0,
      italic: cell.isItalic() !== 0,
      underline: cell.isUnderline() !== 0,
      strikethrough: cell.isStrikethrough() !== 0,
      reverse: cell.isInverse() !== 0,
      width,
      ...(cell.isFgPalette() ? { fgAnsi: cell.getFgColor() } : {}),
      ...(cell.isBgPalette() ? { bgAnsi: cell.getBgColor() } : {}),
    };
  }

  place(other: TerminalScreen, x: number, y: number): void {
    for (let row = 0; row < other.rows && row + y < this.rows; row++) {
      const cells = this.#placed.get(row + y) ?? new Map<number, TerminalCell>();
      for (let column = 0; column < other.columns && column + x < this.columns; column++) {
        cells.set(x + column, other.cell(row, column));
      }
      this.#placed.set(row + y, cells);
    }
  }

  captureTheme(theme = this.theme): CaptureTheme {
    if (theme === undefined) {
      throw new Error("A terminal palette is required for native screenshots");
    }

    return {
      ...theme,
      foreground: this.#paletteOverrides.get("foreground") ?? theme.foreground,
      background: this.#paletteOverrides.get("background") ?? theme.background,
      ansiPalette: Array.from(
        { length: 256 },
        (_, index) =>
          this.#paletteOverrides.get(index) ??
          theme.ansiPalette[index] ??
          `#${color(index, false, false)}`,
      ),
    };
  }

  async writePng(path: string, options: PngOptions = {}, theme?: CaptureTheme): Promise<void> {
    await this.settled();
    const resolved = this.captureTheme(theme);
    const png = await this.#renderPng(options, resolved);
    await Promise.all([
      writeFile(path, png),
      writeFile(path.replace(/\.png$/u, ".theme.json"), `${JSON.stringify(resolved, null, 2)}\n`),
    ]);
  }

  async png(options: PngOptions = {}, theme?: CaptureTheme): Promise<Uint8Array> {
    await this.settled();
    return this.#renderPng(options, this.captureTheme(theme));
  }

  async #renderPng(
    options: PngOptions,
    { foreground, background, ansiPalette }: CaptureTheme,
  ): Promise<Uint8Array> {
    renderer ??= loadRenderer();
    const { fonts, family } = await renderer;
    const firstRow = Math.max(0, options.firstRow ?? 0);
    const lastRow = Math.min(this.rows, options.lastRow ?? this.rows);
    const firstColumn = Math.max(0, options.firstColumn ?? 0);
    const lastColumn = Math.min(this.columns, options.lastColumn ?? this.columns);
    const width = options.cellWidth ?? 10;
    const height = options.cellHeight ?? 21;
    const backgrounds: string[] = [];
    const glyphs: string[] = [];
    for (let row = firstRow; row < lastRow; row++) {
      const y = (row - firstRow) * height;
      for (let column = firstColumn; column < lastColumn; column++) {
        const x = (column - firstColumn) * width;
        const cell = this.cell(row, column);
        const fg =
          cell.fg === "default"
            ? foreground
            : ((cell.fgAnsi === undefined ? undefined : ansiPalette[cell.fgAnsi]) ?? `#${cell.fg}`);
        const bg =
          cell.bg === "default"
            ? background
            : ((cell.bgAnsi === undefined ? undefined : ansiPalette[cell.bgAnsi]) ?? `#${cell.bg}`);
        const ink = cell.reverse ? bg : fg;
        const paper = cell.reverse ? fg : bg;
        if (paper !== background) {
          backgrounds.push(
            `<rect x="${String(x)}" y="${String(y)}" width="${String(width)}" height="${String(height)}" fill="${paper}"/>`,
          );
        }

        if (cell.width === 0) {
          continue;
        }

        for (const position of [
          cell.underline ? height * 0.87 : undefined,
          cell.strikethrough ? height * 0.52 : undefined,
        ]) {
          if (position !== undefined) {
            glyphs.push(
              `<rect x="${String(x)}" y="${String(y + position)}" width="${String(width * cell.width)}" height="1" fill="${ink}"/>`,
            );
          }
        }
        if (cell.data.trim() === "") {
          continue;
        }

        const point = cell.data.codePointAt(0);
        if (point !== undefined && point >= 0x2801 && point <= 0x28ff) {
          const dots = point - 0x2800;
          const positions = [
            [0, 0],
            [0, 1],
            [0, 2],
            [1, 0],
            [1, 1],
            [1, 2],
            [0, 3],
            [1, 3],
          ];
          positions.forEach(([dx = 0, dy = 0], bit) => {
            if ((dots & (1 << bit)) !== 0) {
              glyphs.push(
                `<circle cx="${String(x + ((dx + 0.5) * width) / 2)}" cy="${String(y + ((dy + 0.5) * height) / 4)}" r="1" fill="${ink}"/>`,
              );
            }
          });
        } else {
          const font =
            cell.data === "\u{F0104}" ||
            cell.data === "\u{F0FCE}" ||
            (point !== undefined && point >= 0xe000 && point <= 0xf8ff)
              ? "Hack Nerd Font Mono"
              : family;
          glyphs.push(
            `<text x="${String(x)}" y="${String(y + height * 0.78)}" fill="${ink}" font-family="${font}" font-weight="${cell.bold ? "bold" : "normal"}" font-style="${cell.italic ? "italic" : "normal"}">${escapeXml(cell.data)}</text>`,
          );
        }
      }
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${String((lastColumn - firstColumn) * width)}" height="${String((lastRow - firstRow) * height)}">${backgrounds.join("")}<g xml:space="preserve" font-size="${String(height * 0.75)}">${glyphs.join("")}</g></svg>`;
    const image = new Resvg(svg, {
      background,
      font: { fontBuffers: fonts, monospaceFamily: family },
    });
    try {
      const rendered = image.render();
      try {
        return rendered.asPng().slice();
      } finally {
        rendered.free();
      }
    } finally {
      image.free();
    }
  }
}
