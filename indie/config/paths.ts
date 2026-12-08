import { homedir } from "node:os";
import { join } from "node:path";

export function defaultConfigPaths() {
  const directory = join(process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"), "studio");
  return { directory, toml: join(directory, "config.toml"), json: join(directory, "config.json") };
}
