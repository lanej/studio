import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

interface BrowserHost {
  platform: NodeJS.Platform;
  home: string;
  path: string;
}

/** Retry only a missing bundled browser, never an explicit executable or a launch/diagram error. */
export function missingMermaidBrowser(reason: string, executablePath: string | undefined): boolean {
  return (
    (executablePath ?? "") === "" &&
    /Could not find (?:[Cc]hrome(?:-headless-shell)?|[Cc]hromium)\b/u.test(reason)
  );
}

export function mermaidBrowserCandidates({ platform, home, path }: BrowserHost): string[] {
  if (platform !== "darwin" && platform !== "linux") {
    return [];
  }

  const applications =
    platform === "darwin"
      ? ["/Applications", join(home, "Applications")].flatMap((directory) => [
          join(directory, "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
          join(directory, "Chromium.app", "Contents", "MacOS", "Chromium"),
        ])
      : [];
  const names = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser"];
  const directories = path.split(delimiter).filter(isAbsolute);
  const standard =
    platform === "linux"
      ? [
          "/usr/bin/google-chrome-stable",
          "/usr/bin/google-chrome",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/snap/bin/chromium",
          "/opt/google/chrome/chrome",
        ]
      : [];

  return [
    ...new Set([
      ...directories.flatMap((directory) => names.map((name) => join(directory, name))),
      ...applications,
      ...standard,
    ]),
  ];
}

export async function findMermaidBrowser(
  candidates = mermaidBrowserCandidates({
    platform: process.platform,
    home: homedir(),
    path: process.env["PATH"] ?? "",
  }),
): Promise<string | undefined> {
  for (const candidate of candidates) {
    try {
      if (!(await stat(candidate)).isFile()) {
        continue;
      }

      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Absent, inaccessible or non-executable candidates do not prevent checking the next installation.
    }
  }
  return undefined;
}
