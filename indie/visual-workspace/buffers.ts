import { createRequire } from "node:module";
import { selectorText } from "@lanej/pi-components";
import { change, initial, requireRevision, type Workspace } from "./workspace.ts";

export type View = Readonly<{
  title: string;
  summary: string;
  png: string;
  short?: string;
  label?: string;
}>;

export type Display = { state: Workspace; cache: ReadonlyMap<string, View> };

export type Placement = "show" | "split" | "new_tab";

const requirePhoton: (
  id: "@silvia-odwyer/photon-node",
) => typeof import("@silvia-odwyer/photon-node") = createRequire(import.meta.url);

function validatePng(data: string) {
  if (data.length > 1_398_104) {
    throw new Error("Workspace PNG exceeds 1 MiB.");
  }

  const bytes = Buffer.from(data, "base64");
  if (
    bytes.length > 1024 * 1024 ||
    bytes.toString("base64") !== data ||
    bytes.length < 45 ||
    bytes.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452" ||
    bytes.toString("hex", bytes.length - 12) !== "0000000049454e44ae426082"
  ) {
    throw new Error("Expected a complete base64 PNG.");
  }

  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width === 0 || height === 0 || width > 2048 || height > 1600 || width * height > 2_000_000) {
    throw new Error("Invalid workspace PNG dimensions.");
  }

  // Validate both sizes before publishing. A later resize must not reveal a broken replacement.
  const { PhotonImage } = requirePhoton("@silvia-odwyer/photon-node");
  PhotonImage.new_from_byteslice(bytes).free();
}

export function caption(text: string, limit: number) {
  const value = selectorText(text).replace(/\s+/gu, " ").trim();
  if (value === "" || value.length > limit) {
    throw new Error(`Supply visible workspace text up to ${String(limit)} characters.`);
  }

  return value;
}

function validateView(view: View): View {
  const title = caption(view.title, 80);
  const summary = caption(view.summary, 500);
  const label = view.label === undefined ? title : caption(view.label, 80);
  const { png, short } = view;
  validatePng(png);
  if (short !== undefined) {
    validatePng(short);
  }

  return { title, summary, label, png, ...(short === undefined ? {} : { short }) };
}

// One commit for the entire rendered batch. Preparing siblings never changes the selected pane.
export function replaceViews(
  previous: Display,
  id: string,
  views: ReadonlyMap<string, View>,
  expected: number,
  placement?: Placement,
): Display {
  const { state } = previous;
  requireRevision(state, expected);
  if (!views.has(id)) {
    throw new Error("Missing selected workspace buffer.");
  }

  const cache = new Map(previous.cache);
  for (const [name, view] of views) {
    if (!/^[a-zA-Z0-9_-]{1,48}$/u.test(name)) {
      throw new Error("Invalid workspace buffer ID.");
    }

    if (!cache.has(name) && cache.size >= 9) {
      throw new Error("Nine buffers open. Update an existing ID.");
    }

    // A provider may seed a picker, but may only overwrite the requested buffer.
    if (name === id || !cache.has(name)) {
      cache.set(name, validateView(view));
    }
  }

  if (previous.cache.size === 0) {
    return { state: { ...initial(id), revision: expected + 1 }, cache };
  }

  if (placement === undefined && previous.cache.has(id)) {
    return { state: { ...state, revision: expected + 1 }, cache };
  }

  return { state: change(state, { op: placement ?? "show", metric: id }, expected), cache };
}
