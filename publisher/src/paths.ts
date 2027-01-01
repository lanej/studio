import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Keep an existing installation discoverable when the canonical path has not been created. */
export function publisherPath(canonical: string, legacy: string): string {
  return lstatSync(canonical, { throwIfNoEntry: false }) === undefined &&
    lstatSync(legacy, { throwIfNoEntry: false }) !== undefined
    ? legacy
    : canonical;
}

export function publisherState(explicit?: string, env = process.env, home = homedir()): string {
  const override = explicit ?? env["PUBLISHER_STATE"] ?? env["OCTO_MANAGER_STATE"];
  if (override !== undefined) {
    return resolve(override);
  }

  const canonical = join(home, ".local/state/publisher");
  const legacy = join(home, ".local/state/octo-manager");
  if (lstatSync(legacy, { throwIfNoEntry: false }) === undefined) {
    return canonical;
  }

  if (lstatSync(canonical, { throwIfNoEntry: false }) === undefined) {
    return legacy;
  }

  const resolved = realpathSync(canonical);
  if (resolved === realpathSync(legacy)) {
    return resolved;
  }

  throw new Error(
    "Publisher found both state directories. Select the existing coordinator with --state or PUBLISHER_STATE.",
  );
}

export function isDefaultPublisherState(directory: string): boolean {
  try {
    return resolve(directory) === publisherState(undefined, {});
  } catch {
    // An ambiguous or inaccessible default must remain explicit in a receipt command.
    return false;
  }
}

export function publisherConfig(
  configHome = process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"),
): string {
  return publisherPath(
    join(configHome, "publisher/config.json"),
    join(configHome, "octo-manager/config.json"),
  );
}
