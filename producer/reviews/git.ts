import type { githubPullRequest } from "./target.ts";

export function reviewGitEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    PATH: source["PATH"],
    HOME: source["HOME"],
    XDG_CONFIG_HOME: source["XDG_CONFIG_HOME"],
    XDG_RUNTIME_DIR: source["XDG_RUNTIME_DIR"],
    DBUS_SESSION_BUS_ADDRESS: source["DBUS_SESSION_BUS_ADDRESS"],
    GH_CONFIG_DIR: source["GH_CONFIG_DIR"],
    GH_TOKEN: source["GH_TOKEN"],
    GITHUB_TOKEN: source["GITHUB_TOKEN"],
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
  };
}

export async function fetchReviewRevision(
  git: (args: string[], timeout?: number) => Promise<string>,
  target: NonNullable<ReturnType<typeof githubPullRequest>>,
  revision: { headSha: string; targetSha: string; diffBase: string },
): Promise<void> {
  await git(
    [
      "-c",
      "credential.helper=",
      "-c",
      "credential.https://github.com.helper=!gh auth git-credential",
      "fetch",
      "--quiet",
      "--depth=1",
      "--no-tags",
      "--no-write-fetch-head",
      `https://github.com/${target.repository}.git`,
      ...new Set([revision.headSha, revision.targetSha, revision.diffBase]),
    ],
    60_000,
  );
}
