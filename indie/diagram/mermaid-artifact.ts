import {
  defaultMermaidAppearance,
  defaultMermaidTimeoutMs,
  maximumMermaidTimeoutMs,
  type StudioConfig,
} from "../config.ts";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { selectorText } from "@lanej/pi-components";
import { processFailure, signalProcessGroup } from "../process.ts";
import { diagramBounds, diagramRasterScale } from "./mermaid-layout.ts";
import { mermaidTheme } from "./mermaid-theme.ts";
import { findMermaidBrowser, missingMermaidBrowser } from "./mermaid-browser.ts";

export const mermaidSourceLimit = 50_000;

export type MermaidArtifact =
  | { status: "rendered"; sourcePath: string; svgPath: string; pngPath: string }
  | { status: "source-only"; sourcePath: string; reason: string };

interface RenderOptions {
  signal?: AbortSignal;
  executable?: string;
  timeoutMs?: number;
  appearance?: Pick<StudioConfig["display"]["mermaid"], "theme" | "background">;
}

const rendererPolicy = {
  securityLevel: "strict",
  maxTextSize: mermaidSourceLimit,
  // Preserve Mermaid's default site-controlled keys and the Studio palette
  // when an input contains frontmatter or a diagram-level init directive.
  secure: [
    "secure",
    "securityLevel",
    "startOnLoad",
    "maxTextSize",
    "suppressErrorRendering",
    "maxEdges",
    "look",
    "theme",
    "themeCSS",
    "themeVariables",
    "dompurifyConfig",
  ],
};

async function runRenderer(
  executable: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const unix = process.platform !== "win32";
  const path = (process.env["PATH"] ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  const child = spawn(executable, args, {
    cwd,
    env: { ...process.env, PATH: path },
    stdio: ["ignore", "ignore", "pipe"],
    detached: unix,
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (stderr.length < 4096) {
      stderr += chunk.slice(0, 4096 - stderr.length);
    }
  });
  await new Promise<void>((done, reject) => {
    let escalation: NodeJS.Timeout | undefined;
    const terminate = (name: NodeJS.Signals) => {
      try {
        if (unix && child.pid !== undefined) {
          signalProcessGroup(child.pid, name);
        } else {
          child.kill(name);
        }
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const cancel = () => {
      // Puppeteer owns Chromium in a separate process group. Give the CLI
      // time to run its signal handler and close that browser.
      terminate("SIGTERM");
      escalation = setTimeout(() => {
        terminate("SIGKILL");
      }, 1000);
      escalation.unref();
    };
    const cleanup = () => {
      signal.removeEventListener("abort", cancel);
      clearTimeout(escalation);
    };
    signal.addEventListener("abort", cancel, { once: true });
    child.once("error", (error) => {
      cleanup();
      reject(
        processFailure(error).code === "ENOENT"
          ? new Error(
              "Mermaid CLI (mmdc) was not found on PATH. Install it and retry to generate SVG and PNG.",
            )
          : error,
      );
    });
    child.once("close", (code, killedBy) => {
      cleanup();
      if (signal.aborted) {
        reject(new Error("Mermaid CLI rendering was interrupted"));
      } else if (code === 0) {
        done();
      } else {
        const detail = selectorText(stderr).replace(/\s+/gu, " ").trim().slice(0, 1000);
        reject(
          new Error(
            `Mermaid CLI exited with ${String(killedBy ?? code)}${detail === "" ? "" : ` — ${detail}`}`,
          ),
        );
      }
    });
    if (signal.aborted) {
      cancel();
    }
  });
}

const imageFormats = ["svg", "png"] as const;

type ImageFormat = (typeof imageFormats)[number];

async function checkImage(path: string, format: ImageFormat) {
  const info = await lstat(path);
  const limit = format === "png" ? 4 * 1024 * 1024 : 8 * 1024 * 1024;
  if (!info.isFile() || info.size === 0 || info.size > limit) {
    throw new Error(
      `Mermaid CLI produced an empty, oversized, or non-file ${format.toUpperCase()} output`,
    );
  }

  const bytes = await readFile(path);
  if (format === "svg") {
    const xml = bytes.toString("utf8").trim();
    if (!/^(?:<\?xml\s[^?]*\?>\s*)?<svg\b/u.test(xml) || !xml.endsWith("</svg>")) {
      throw new Error("Mermaid CLI did not produce a complete SVG");
    }

    return;
  }

  if (
    bytes.length < 45 ||
    !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    bytes.toString("ascii", 12, 16) !== "IHDR" ||
    bytes.toString("ascii", bytes.length - 8, bytes.length - 4) !== "IEND"
  ) {
    throw new Error("Mermaid CLI did not produce a complete PNG");
  }

  const pixels = bytes.readUInt32BE(16) * bytes.readUInt32BE(20);
  if (pixels === 0 || pixels > 16_000_000) {
    throw new Error("Rendered PNG exceeds the terminal preview dimensions");
  }
}

async function missingImages(directory: string): Promise<ImageFormat[]> {
  const info = await lstat(directory).catch((error: unknown) => {
    if (processFailure(error).code !== "ENOENT") {
      throw error;
    }

    return undefined;
  });
  if (!info) {
    return [...imageFormats];
  }

  if (!info.isDirectory()) {
    throw new Error("Mermaid output path is not a directory");
  }

  const missing: ImageFormat[] = [];
  for (const format of imageFormats) {
    try {
      await checkImage(join(directory, `diagram.${format}`), format);
    } catch (error) {
      if (processFailure(error).code !== "ENOENT") {
        throw error;
      }

      missing.push(format);
    }
  }
  return missing;
}

export async function renderMermaidArtifact(
  root: string,
  source: string,
  options: RenderOptions = {},
): Promise<MermaidArtifact> {
  options.signal?.throwIfAborted();
  if (source.trim() === "" || source.length > mermaidSourceLimit) {
    throw new Error(
      `Mermaid diagrams must contain between 1 and ${String(mermaidSourceLimit)} characters`,
    );
  }

  const timeoutMs = options.timeoutMs ?? defaultMermaidTimeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > maximumMermaidTimeoutMs) {
    throw new Error(
      `Mermaid rendering requires a timeout of 1 to ${String(maximumMermaidTimeoutMs)} ms`,
    );
  }

  const { theme, background } = options.appearance ?? defaultMermaidAppearance;
  const siteConfig = {
    ...(theme === mermaidTheme.theme ? mermaidTheme : { theme }),
    ...rendererPolicy,
  };
  const digest = createHash("sha256").update(source, "utf8").digest("hex");
  const directory = resolve(root, digest);
  const renderDirectory = `rendered-${createHash("sha256")
    .update(
      JSON.stringify({ config: siteConfig, background: background.toUpperCase(), rasterPolicy: 2 }),
    )
    .digest("hex")}`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) {
    throw new Error("Mermaid artifact path is not a directory");
  }

  const stage = await mkdtemp(join(directory, ".render-"));
  const input = join(stage, "diagram.mmd");
  const sourcePath = join(directory, "diagram.mmd");
  const output = join(directory, renderDirectory);
  const rendered = {
    status: "rendered",
    sourcePath,
    svgPath: join(output, "diagram.svg"),
    pngPath: join(output, "diagram.png"),
  } as const;
  try {
    // Link only after the complete source is written. Concurrent requests can
    // reuse it, and a later render never overwrites a user's edited source.
    const candidate = join(stage, "source");
    await writeFile(candidate, source, { mode: 0o600 });
    try {
      await link(candidate, sourcePath);
    } catch (error) {
      if (processFailure(error).code !== "EEXIST") {
        throw error;
      }

      const existing = await lstat(sourcePath);
      if (
        !existing.isFile() ||
        existing.size !== Buffer.byteLength(source) ||
        (await readFile(sourcePath, "utf8")) !== source
      ) {
        throw new Error(
          "The saved Mermaid source has changed; move it before recreating this artifact",
        );
      }
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = !options.signal ? timeout : AbortSignal.any([options.signal, timeout]);
    try {
      const missing = await missingImages(output);
      if (missing.length === 0) {
        signal.throwIfAborted();
        return rendered;
      }

      // The editable source is already visible. Render missing formats from our
      // own snapshot even if an editor changes that file between invocations.
      await writeFile(input, source, { mode: 0o600 });
      const drafts = join(stage, "rendered");
      await mkdir(drafts, { mode: 0o700 });
      const config = join(stage, "mermaid.json");
      await writeFile(config, JSON.stringify(siteConfig), { mode: 0o600 });
      let browserConfig: string | undefined;
      for (const format of missing) {
        const destination = join(drafts, `diagram.${format}`);
        // Older mmdc versions accept Sage Midnight's "base" theme in the config but reject it via -t.
        const args = ["-i", input, "-o", destination, "-c", config, "-b", background];
        if (format === "png") {
          const svg = await readFile(
            join(missing.includes("svg") ? drafts : output, "diagram.svg"),
            "utf8",
          );
          const scale = diagramRasterScale(diagramBounds(svg));
          if (scale > 1) {
            args.push("-s", String(scale));
          }
        }

        try {
          await runRenderer(
            options.executable ?? "mmdc",
            browserConfig === undefined ? args : [...args, "-p", browserConfig],
            stage,
            signal,
          );
        } catch (error) {
          signal.throwIfAborted();
          const reason = processFailure(error).message;
          if (
            browserConfig !== undefined ||
            !missingMermaidBrowser(reason, process.env["PUPPETEER_EXECUTABLE_PATH"])
          ) {
            throw error;
          }

          const browser = await findMermaidBrowser();
          signal.throwIfAborted();
          if (browser === undefined) {
            throw new Error(
              `${reason} Set PUPPETEER_EXECUTABLE_PATH to an installed Chrome or Chromium executable, or install Puppeteer's browser and retry.`,
            );
          }

          browserConfig = join(stage, "puppeteer.json");
          await writeFile(browserConfig, JSON.stringify({ executablePath: browser }), {
            mode: 0o600,
          });
          await runRenderer(
            options.executable ?? "mmdc",
            [...args, "-p", browserConfig],
            stage,
            signal,
          );
        }
        await checkImage(destination, format);
      }
      signal.throwIfAborted();
      if (missing.length === imageFormats.length) {
        try {
          await rename(drafts, output);
          return rendered;
        } catch (error) {
          // A competing render can publish the directory while we render.
          const { code } = processFailure(error);
          if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM") {
            throw error;
          }
        }
      }

      if (!(await lstat(output)).isDirectory()) {
        throw new Error("Mermaid output path is not a directory");
      }

      for (const format of missing) {
        const name = `diagram.${format}`;
        try {
          await link(join(drafts, name), join(output, name));
        } catch (error) {
          if (processFailure(error).code !== "EEXIST") {
            throw error;
          }
        }
      }
      // Also check any files the user or another render supplied concurrently.
      await Promise.all(
        imageFormats.map((format) => checkImage(join(output, `diagram.${format}`), format)),
      );
      return rendered;
    } catch (error) {
      options.signal?.throwIfAborted();
      const failure = processFailure(error);
      const reason = timeout.aborted ? "Mermaid CLI timed out." : failure.message;
      return { status: "source-only", sourcePath, reason };
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
