import { publisherState } from "../paths.js";
import { commands as diagnosticsCommands } from "../diagnostics/diagnostics-commands.js";
import { commands as issueCommands } from "../issues/issue-commands.js";
import { commands as applicationCommands } from "./application-commands.js";
import { commands as publicationCommands } from "../publication/publication-commands.js";
import { commands as trackingCommands } from "../tracking/tracking-commands.js";
import { commands as subscriptionsCommands } from "../tracking/subscriptions-commands.js";
import { commands as notificationsCommands } from "../notifications/notifications-commands.js";
import { commands as mergingCommands } from "../merging/merging-commands.js";
import { commands as repairsCommands } from "../repairs/repairs-commands.js";
import { commands as activityCommands } from "../activity/activity-commands.js";
import { commands as reviewCommands } from "../review/commands.js";
import { commands as historyCommands } from "../submissions/history-commands.js";
import { Command, Help, Option, CommanderError, InvalidArgumentError } from "commander";
import { agentMode, readOnlyCommand } from "./mode.js";
import { readSkill, skillTopics } from "./skill.js";
import type { Capability, CommandSpec, ParsedCommand, Options } from "./contracts.js";

export type { ParsedCommand } from "./contracts.js";
const groupHelp: Readonly<Record<string, string>> = {
  pr: "Plan, validate, publish, and track pull requests",
  review: "Request, inspect, and publish independent Producer reviews",
};
const groupTopics: Readonly<Partial<Record<string, string>>> = {
  review: "review",
  publication: "publication",
  chain: "merge",
  dependency: "merge",
  reference: "merge",
};
const capabilityTopics: Readonly<Partial<Record<Capability, string>>> = {
  review: "review",
  publication: "publication",
  merging: "merge",
};
const commandTopics: Readonly<Partial<Record<string, string>>> = {
  "pr plan": "review",
  "pr evidence": "review",
  "pr evidence-init": "review",
  merge: "merge",
};
const optionHelp: Readonly<Record<string, string>> = {
  "--no-review-intake": "Skip seeding the repository review-intake policy",
  "--base <ref>": "Target Git ref from the PR base",
  "--head <ref>": "Proposed Git ref (default: HEAD)",
  "--scope <scope>": "Choose personal or repository policy storage",
  "--personal": "Evaluate private contributor evidence only",
  "--require-complete": "Exit unsuccessfully unless all triggered evidence contracts are complete",
  "--manifest <path>": "Versioned producer evidence manifest",
  "--producer <name>": "Optional saved-evidence producer (viewrule)",
  "--producer-input <path>": "Producer-specific JSON input",
  "--assessment <path>": "Assessment JSON pinned to the review briefing",
  "--body-file <path>": "Markdown file containing the PR description",
  "--producer-socket <path>": "Private Unix socket for the Producer review service",
  "--request-id <id>": "Stable request ID to reuse when retrying the same request",
};
const identity = [
  "--agent-id <id>",
  "--thread-id <id>",
  "--harness <name>",
  "--endpoint <name>",
  "--label <topic>",
];
const request = ["--request-id <id>"];
const publication = [
  "--title <title>",
  "--body <text>",
  "--body-file <path>",
  "--repo <repository>",
  "--head <branch>",
  "--expected-head <sha>",
  "--base <branch>",
  "--draft",
  "--track",
  "--no-track",
  ...identity,
  ...request,
];
export const commandSpecs: CommandSpec[] = [
  ...issueCommands,
  ...applicationCommands,
  ...publicationCommands,
  ...trackingCommands,
  ...subscriptionsCommands,
  ...notificationsCommands,
  ...mergingCommands,
  ...repairsCommands,
  ...activityCommands,
  ...diagnosticsCommands,
  ...historyCommands,
  ...reviewCommands,
];
// These forms occur in durable notices or installed hook definitions.
const compatibility: CommandSpec[] = [
  {
    path: "submit-pr",
    route: "submit-pr",
    capability: "publication",
    description: "Publication hook entrypoint",
    options: publication,
  },
  {
    path: "track",
    route: "track",
    capability: "tracking",
    description: "Tracking hook entrypoint",
    options: ["--url <url>", ...identity],
  },
  {
    path: "acknowledge-digest <id>",
    route: "acknowledge-digest",
    capability: "notifications",
    description: "Stored digest receipt",
    options: ["--revision <revision>", ...identity],
  },
  {
    path: "acknowledge-message <id>",
    route: "acknowledge-message",
    capability: "notifications",
    description: "Stored message receipt",
    options: identity,
  },
  {
    path: "submission <id>",
    route: "submission",
    capability: "publication",
    description: "Stored publication inspection",
  },
];

function integer(value: string): string {
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new InvalidArgumentError("Expected a nonnegative safe integer");
  }

  return value;
}

export function commandTree(
  env: NodeJS.ProcessEnv,
  execute: (parsed: ParsedCommand) => void | Promise<void>,
  output?: {
    writeOut?: (value: string) => void;
    writeErr?: (value: string) => void;
  },
): Command {
  const helpTopics = new Map<Command, string>();
  const fullInspectionCommands = new Set<Command>();
  const fullOption = new Option(
    "--full",
    "Full read-only inspection; retain all page/filter arguments",
  );
  const usage = new Help();
  usage.showGlobalOptions = true;
  const root = new Command()
    .configureOutput({ writeErr: () => {}, ...output })
    .configureHelp({
      showGlobalOptions: true,
      visibleGlobalOptions(command) {
        return usage
          .visibleGlobalOptions(command)
          .filter((option) => option !== fullOption || fullInspectionCommands.has(command));
      },
      formatHelp(command, helper) {
        if (!agentMode(command.optsWithGlobals()["agent"] === true, env)) {
          return usage.formatHelp(command, helper);
        }

        if (command === root) {
          return readSkill();
        }

        const topic = helpTopics.get(command);
        const syntax = usage.formatHelp(command, helper);

        return topic === undefined
          ? syntax
          : readSkill(topic) + "\n```text\n" + syntax.trimEnd() + "\n```\n";
      },
    })
    .name("publisher")
    .description("Track pull requests and coordinate agent work")
    .version("0.1.0")
    .exitOverride();
  root
    .option("--state <directory>", "Coordinator state directory")
    .option("--cwd <directory>", "Caller working directory")
    .option("--json", "Structured output")
    .option("--agent", "Concise JSON with complete result pages and workflow help")
    .addOption(fullOption);
  const groups = new Map<string, Command>();
  for (const spec of [...commandSpecs, ...compatibility.map((s) => ({ ...s, hidden: true }))]) {
    const words = spec.path.split(" ");
    let parent = root;
    for (
      let i = 0;
      i < words.length - 1 &&
      !(words[i + 1] ?? "").startsWith("<") &&
      !(words[i + 1] ?? "").startsWith("[");
      i++
    ) {
      const prefix = words.slice(0, i + 1).join(" ");
      let group = groups.get(prefix);
      if (!group) {
        group = parent
          .command(words[i] ?? "")
          .description(groupHelp[prefix] ?? `${prefix} commands`);
        groups.set(prefix, group);
        const topic = groupTopics[prefix];
        if (topic !== undefined) {
          helpTopics.set(group, topic);
        }
      }

      parent = group;
    }
    const consumed = parent === root ? 0 : parent.name().split(" ").length;
    const groupDepth = [...groups].find(([, c]) => c === parent)?.[0].split(" ").length ?? consumed;
    const command = parent
      .command(words.slice(groupDepth).join(" "), {
        hidden: spec.hidden ?? false,
      })
      .description(spec.description);
    const route = spec.route.split(" ");
    if (readOnlyCommand(route)) {
      fullInspectionCommands.add(command);
    }

    const helpTopic = commandTopics[spec.route] ?? capabilityTopics[spec.capability];
    if (helpTopic !== undefined) {
      helpTopics.set(command, helpTopic);
    }

    const argument = command.registeredArguments[0];
    if (spec.route === "skill" && argument !== undefined) {
      argument.description = "Workflow topic (omit to show the topic index)";
      argument.choices(skillTopics);
    }

    if (spec.afterHelp !== undefined) {
      command.addHelpText("after", "\n" + spec.afterHelp);
    }

    for (const flags of spec.options ?? []) {
      const option = new Option(
        flags,
        optionHelp[flags] ?? flags.split(" ")[0]?.replace(/^--/u, "").replaceAll("-", " "),
      );
      if (/--(?:after|revision|version|policy-version|sample-count|github-hours)\b/u.test(flags)) {
        option.argParser(integer);
      }

      if (flags === "--check <name>") {
        option.argParser((name, previous: string[] | undefined) => [...(previous ?? []), name]);
      }

      if (flags === "--on") {
        option.conflicts("off");
      }

      if (flags === "--off") {
        option.conflicts("on");
      }

      const required: Record<string, string[]> = {
        track: ["url"],
        "migrate-repository": ["repository-id"],
        "submit summarize-pr": ["url"],
        rebase: ["url", "profile", "request-id"],
        "merge-ready": ["head"],
        "queue-chain": ["intent-file"],
        "dependency-confirm": ["pr", "prerequisite", "reason"],
        "review-request": ["producer-socket", "request-id"],
        "review-status": ["producer-socket"],
        "review-publish": ["producer-socket"],
        "record-activity": ["name", "outcome", "operation-id", "request-id", "detail"],
      };
      if (required[spec.route]?.includes(flags.split(" ")[0]?.slice(2) ?? "") === true) {
        option.makeOptionMandatory();
      }

      if (flags === "--theme <theme>") {
        option.choices(["terminal", "dark", "light", "contrast", "mono"]);
      }

      if (flags === "--outcome <outcome>") {
        option.choices(["attempted", "succeeded", "failed", "uncertain"]);
      }

      if (flags === "--tier <tier>") {
        option.choices(["routine", "standard", "complex"]);
      }

      command.addOption(option);
    }
    command.action((...args: unknown[]) => {
      const values: Options = {};
      let checkNames: string[] | undefined;
      const options: unknown = command.optsWithGlobals();
      if (typeof options !== "object" || options === null) {
        throw new Error("Invalid command options");
      }

      const entries: [string, unknown][] = Object.entries(options);
      for (const [key, value] of entries) {
        if (
          key === "check" &&
          Array.isArray(value) &&
          value.every((item: unknown) => typeof item === "string")
        ) {
          checkNames = value;
          continue;
        }

        if (typeof value !== "string" && typeof value !== "boolean" && value !== undefined) {
          throw new Error("Invalid option value");
        }

        values[key.replace(/[A-Z]/gu, (c) => "-" + c.toLowerCase())] = value;
      }
      const positionals = [
        ...route,
        ...args
          .slice(0, command.registeredArguments.length)
          .filter((v): v is string => typeof v === "string"),
      ];
      const terminal = values["terminal"] === true;
      if (terminal && (values.json === true || values.agent === true || values.full === true)) {
        throw new Error("--terminal cannot be combined with --json, --agent, or --full");
      }

      const agent = !terminal && agentMode(values.agent === true, env),
        full = values.full === true;
      if (full && !readOnlyCommand(positionals)) {
        throw new Error("--full is available only for read-only inspection commands");
      }

      if (agent && !full && values.watch === true) {
        throw new Error(
          "Agent mode uses bounded responses; inspect events without --watch or explicitly use --full",
        );
      }

      const json = values.json === true || agent || full;
      values.state = publisherState(values.state, env);
      const environmentThread = env["CODEX_THREAD_ID"],
        environmentAgent = (env["PUBLISHER_AGENT_ID"] ?? env["OCTO_MANAGER_AGENT_ID"])?.trim();
      if (
        spec.capability !== "merging" &&
        spec.capability !== "notifications" &&
        !["track", "register-agent", "assign", "inbox"].includes(spec.route) &&
        values["thread-id"] === undefined &&
        environmentThread !== undefined
      ) {
        values["thread-id"] = environmentThread;
      }

      if (
        values["agent-id"] === undefined &&
        environmentAgent !== undefined &&
        environmentAgent !== ""
      ) {
        values["agent-id"] = environmentAgent;
      }

      values.json = json;

      return execute({
        capability: spec.capability,
        positionals,
        values,
        ...(checkNames === undefined ? {} : { checkNames }),
        output: { agent, json, full },
      });
    });
  }
  return root;
}

export { CommanderError };
