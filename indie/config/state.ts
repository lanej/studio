import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function stateDirectory(): string {
  return resolve(
    process.env["STUDIO_STATE_DIR"] ??
      join(process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"), "studio"),
  );
}
