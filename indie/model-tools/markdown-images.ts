import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  convertToPng,
  detectSupportedImageMimeType,
  resizeImage,
  resolveReadPathAsync,
} from "@earendil-works/pi-coding-agent";
import {
  getImageDimensions,
  Image,
  type ImageDimensions,
  type ImageProtocol,
} from "@earendil-works/pi-tui";

import { run } from "../process.ts";

const maxFileBytes = 16 * 1024 * 1024;
const maxPixels = 16_000_000;
const resizeTargetBytes = 1024 * 1024;
// Each Kitty placement owns its encoded rows, even when two links refer to the same file.
const maxPreviews = 32;
const maxEncodedCharacters = Math.ceil(maxFileBytes / 3) * 4;

function inside(root: string, path: string) {
  const from = relative(root, path);
  return from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}

async function documentLocation(path: string, cwd: string) {
  const document = await resolveReadPathAsync(path, cwd);
  const [dir, workingDir] = await Promise.all([realpath(dirname(document)), realpath(cwd)]);
  const env = { ...process.env };
  delete env["GIT_DIR"];
  delete env["GIT_WORK_TREE"];
  delete env["GIT_COMMON_DIR"];
  const top = await run("git", ["rev-parse", "--show-toplevel"], {
    cwd: workingDir,
    env,
    timeout: 2000,
  })
    .then((value) => realpath(value.replace(/\r?\n$/u, "")))
    .catch(() => workingDir);
  const root = inside(top, workingDir) ? top : workingDir;
  // Generated documents outside the working tree may reference their own directory.
  return { base: pathToFileURL(document), root: inside(root, dir) ? root : dir };
}

interface Raster {
  data: string;
  mimeType: string;
  dimensions: ImageDimensions;
}

async function localRaster(
  href: string,
  location: Awaited<ReturnType<typeof documentLocation>>,
  protocol: ImageProtocol,
): Promise<Raster | undefined> {
  const url = new URL(href, location.base);
  if (url.protocol !== "file:" || url.host !== "") {
    return undefined;
  }

  const path = await realpath(fileURLToPath(url));
  if (!inside(location.root, path)) {
    return undefined;
  }

  // Nonblocking open also lets us reject a FIFO without waiting for a writer.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  let bytes: Buffer;
  let mimeType: string | null;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size === 0 || info.size > maxFileBytes) {
      return undefined;
    }

    const current = await realpath(path);
    if (!inside(location.root, current)) {
      return undefined;
    }

    const named = await stat(current);
    if (named.ino !== info.ino || named.dev !== info.dev) {
      return undefined;
    }

    const header = Buffer.alloc(Math.min(info.size, 4100));
    const first = await file.read(header, 0, header.length, 0);
    mimeType = detectSupportedImageMimeType(header.subarray(0, first.bytesRead));
    if (mimeType === null) {
      return undefined;
    }

    bytes = Buffer.alloc(info.size);
    header.copy(bytes, 0, 0, first.bytesRead);
    let offset = first.bytesRead;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) {
        return undefined;
      }

      offset += bytesRead;
    }
  } finally {
    await file.close();
  }
  let data = bytes.toString("base64");
  let dimensions = getImageDimensions(data, mimeType);
  if (
    !dimensions ||
    dimensions.widthPx <= 0 ||
    dimensions.heightPx <= 0 ||
    dimensions.widthPx * dimensions.heightPx > maxPixels
  ) {
    return undefined;
  }

  let outputType = mimeType;
  if (
    bytes.length > resizeTargetBytes ||
    Math.max(dimensions.widthPx, dimensions.heightPx) > 2000
  ) {
    const preview = await resizeImage(bytes, mimeType, {
      maxWidth: 2000,
      maxHeight: 2000,
      maxBytes: resizeTargetBytes,
    });
    if (!preview) {
      return undefined;
    }

    data = preview.data;
    outputType = preview.mimeType;
    dimensions = { widthPx: preview.width, heightPx: preview.height };
  }

  if (protocol === "kitty" && outputType !== "image/png") {
    const png = await convertToPng(data, outputType);
    if (!png) {
      return undefined;
    }

    const size = getImageDimensions(png.data, png.mimeType);
    if (!size) {
      return undefined;
    }

    return { ...png, dimensions: size };
  }

  return { data, mimeType: outputType, dimensions };
}

// One expanded read owns its bytes and placements. Image links never enter the model's tool result.
export class MarkdownImages {
  private readonly requested = new Set<string>();
  private readonly assets = new Map<string, Raster>();
  private readonly placements = new Map<number, Image>();
  private location?: ReturnType<typeof documentLocation>;
  private loading = Promise.resolve();
  private active = true;
  private storedCharacters = 0;
  private displayedCharacters = 0;

  constructor(
    readonly path: string,
    readonly cwd: string,
    readonly protocol: ImageProtocol,
    readonly widthCells: number | "auto",
    private readonly invalidate: () => void,
  ) {}

  dispose() {
    this.active = false;
    this.requested.clear();
    this.assets.clear();
    this.placements.clear();
  }

  private canLoad() {
    return (
      this.active &&
      this.assets.size < maxPreviews &&
      this.placements.size < maxPreviews &&
      this.storedCharacters < maxEncodedCharacters &&
      this.displayedCharacters < maxEncodedCharacters
    );
  }

  render(href: string, alt: string, occurrence: number): Image | undefined {
    if (
      !this.active ||
      href === "" ||
      href.startsWith("#") ||
      /^(?:[a-z][a-z\d+.-]*:|[/\\]{2})/iu.test(href)
    ) {
      return undefined;
    }

    const asset = this.assets.get(href);
    if (asset) {
      let image = this.placements.get(occurrence);
      if (!image) {
        if (
          this.placements.size >= maxPreviews ||
          this.displayedCharacters + asset.data.length > maxEncodedCharacters
        ) {
          return undefined;
        }

        this.displayedCharacters += asset.data.length;
        image = new Image(
          asset.data,
          asset.mimeType,
          { fallbackColor: () => alt },
          { maxWidthCells: this.widthCells === "auto" ? Infinity : this.widthCells },
          asset.dimensions,
        );
        this.placements.set(occurrence, image);
      }

      return image;
    }

    // A rejected href is probed once, but only a successful raster uses a preview slot.
    if (!this.requested.has(href) && this.canLoad()) {
      this.requested.add(href);
      this.loading = this.loading
        .then(async () => {
          if (!this.canLoad()) {
            return;
          }

          this.location ??= documentLocation(this.path, this.cwd);
          const raster = await localRaster(href, await this.location, this.protocol);
          if (
            raster &&
            this.canLoad() &&
            this.storedCharacters + raster.data.length <= maxEncodedCharacters &&
            this.displayedCharacters + raster.data.length <= maxEncodedCharacters
          ) {
            this.storedCharacters += raster.data.length;
            this.assets.set(href, raster);
            this.invalidate();
          }
        })
        .catch(() => {
          /* Missing or unreadable images retain their Markdown alt text. */
        });
    }

    return undefined;
  }
}
