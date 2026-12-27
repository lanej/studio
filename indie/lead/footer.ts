import { configuredThemeVariables, usesThemeBase } from "../components/theme-identity.ts";
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { parseColor, sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { z } from "zod";
import { ReasoningLevel } from "../config.ts";
import { type FooterGit, watchFooterGit } from "./footer-git.ts";
import { githubLink } from "../components/github-links.ts";
import { LeadMode } from "../planning/plan.ts";
import { run } from "../process.ts";
import sage from "../resources/sage-midnight.json" with { type: "json" };
import sageUI from "../resources/sage-terminal-ui.json" with { type: "json" };
import sageSymbols from "../resources/sage-statusline.json" with { type: "json" };
import { AttendanceLabel, FooterStatus } from "../components/status.ts";
import { isEntry, isMessageRole, PiEntryType, PiMessageRole } from "../integrations/pi-contract.ts";

const clean = (value: string) => value.replace(/\p{Cc}/gu, " ").trim();
const separator = " ";
const tokenCount = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const indieGlyph = "✦";
const agentGlyph = "✧";
const thinkingTokenGlyph = "\u{F09D1}";
const sageFooter = {
  background: parseColor(sage.vars.footerBg),
  directoryBackground: parseColor(sage.vars.footerDirectoryBg),
  modelBackground: parseColor(sage.vars.footerModelBg),
};
const defaultSymbols: typeof sageSymbols = {
  directory: "▸",
  linkedWorktree: "▣",
  branch: "↱",
  changedFiles: "Δ",
  addedLines: "+",
  removedLines: "−",
  untrackedFiles: "?",
  pullRequest: "",
  contextUsage: "◔",
  directoryDivider: "\uE0B0",
  modelDivider: "\uE0B2",
  planning: "◇",
  applying: "◐",
  implementing: "◆",
};
const primaryStatus = new Set<string>([
  FooterStatus.Agents,
  FooterStatus.Bead,
  FooterStatus.Plan,
  FooterStatus.Morris,
  FooterStatus.Workspace,
]);
const morrisPrimaryStatus = new Set<string>([...primaryStatus, FooterStatus.Attendance]);

const modeGlyph = {
  [LeadMode.Planning]: ["planning", "warning"],
  [LeadMode.Applying]: ["applying", "warning"],
  [LeadMode.Implementing]: ["implementing", "accent"],
} satisfies Record<LeadMode, [keyof typeof sageSymbols, ThemeColor]>;

const reasoningGlyph = {
  [ReasoningLevel.Off]: sageUI.symbols["model.reasoning.off"],
  [ReasoningLevel.Minimal]: sageUI.symbols["model.reasoning.minimal"],
  [ReasoningLevel.Low]: sageUI.symbols["model.reasoning.low"],
  [ReasoningLevel.Medium]: sageUI.symbols["model.reasoning.medium"],
  [ReasoningLevel.High]: sageUI.symbols["model.reasoning.high"],
  [ReasoningLevel.ExtraHigh]: sageUI.symbols["model.reasoning.extra_high"],
  max: sageUI.symbols["model.reasoning.extra_high"],
} satisfies Record<ModelThinkingLevel, string>;
const reasoningLevelSchema = z.enum([...Object.values(ReasoningLevel), "max"]);

const modelVariantGlyph = new Map([
  ["sol", "\uE30D"],
  ["luna", "\uF186"],
  ["terra", "\uF0AC"],
  ["astra", "\uF005"],
]);

export function footerModelLabel(id: string): string {
  const [, gpt, reasoning, variant] =
    /^(?:openai\.)?(?:gpt-(\d+(?:\.\d+)?o?)|(o\d+))(?:-([a-z0-9][a-z0-9-]*))?$/u.exec(id) ?? [];
  const version = gpt ?? reasoning;
  if (version === undefined) return id;
  const name =
    variant === undefined
      ? ""
      : (modelVariantGlyph.get(variant) ?? `${variant.charAt(0).toUpperCase()}${variant.slice(1)}`);
  return name === "" ? `⊛ ${version}` : `⊛ ${version} ${name}`;
}

function entryUsage(entry: SessionEntry) {
  if (isEntry(entry, PiEntryType.Message)) {
    const { message } = entry;
    if (isMessageRole(message, PiMessageRole.Assistant) || isMessageRole(message, PiMessageRole.ToolResult)) {
      return message.usage;
    }
  } else if (
    isEntry(entry, PiEntryType.Usage) ||
    isEntry(entry, PiEntryType.Compaction) ||
    isEntry(entry, PiEntryType.BranchSummary)
  ) {
    return entry.usage;
  }
  return undefined;
}

export function footerDirectory(cwd: string) {
  const local = relative(homedir(), cwd);
  const underHome = !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`);
  return { local, underHome, label: clean(underHome ? (local === "" ? "~" : "~/" + local) : cwd) };
}

export function installFooter(
  ctx: ExtensionContext,
  reasoning: () => string,
  trackedPullRequest: (() => string | undefined) | undefined,
  refreshMs: number,
  idle: () => string[] = () => [],
): void {
  ctx.ui.setFooter((tui, theme, data) => {
    const cwd = ctx.cwd;
    const home = homedir();
    const { local, underHome, label } = footerDirectory(cwd);
    const prefix = underHome ? "~/" : "";
    let directory = label;
    let disposed = false;
    let tick: ReturnType<typeof setTimeout> | undefined;
    if (local !== "" || !underHome)
      void run("shortpath", ["--null", "--", underHome ? local : cwd], {
        cwd: home,
        timeout: 1000,
      })
        .then((output) => {
          const [label, end, ...extra] = output.split("\0");
          if (disposed || label === undefined || label === "" || end !== "" || extra.length > 0) return;
          directory = clean(prefix + label);
          tui.requestRender();
        })
        .catch(() => {
          // Keep the full directory label if the optional executable is unavailable.
        });
    let git: FooterGit = {};
    const stopGit = watchFooterGit(
      cwd,
      trackedPullRequest,
      (status) => {
        git = status;
        tui.requestRender();
      },
      refreshMs,
    );
    const stop = data.onBranchChange(() => {
      tui.requestRender();
    });
    return {
      dispose() {
        disposed = true;
        clearTimeout(tick);
        stop();
        stopGit();
      },
      invalidate() {},
      render(width) {
        const labels = idle();
        if (labels.length > 0 && tick === undefined) {
          tick = setTimeout(() => {
            tick = undefined;
            if (!disposed) tui.requestRender();
          }, 1000);
          tick.unref();
        }
        return renderSessionFooter(width, theme, {
          directory,
          git,
          labels,
          branch: clean(data.getGitBranch() ?? ""),
          statuses: data.getExtensionStatuses(),
          model: ctx.model?.id ?? "No model",
          hasReasoning: ctx.model?.reasoning === true,
          reasoning: reasoning(),
          percent: ctx.getContextUsage()?.percent ?? 0,
          totals: sessionTotals(ctx.sessionManager.getEntries()),
        });
      },
    };
  });
}

export function sessionTotals(entries: readonly SessionEntry[]) {
  let cost = 0;
  let input = 0;
  let output = 0;
  let thinking: number | undefined;
  let incompleteThinking = false;
  for (const entry of entries) {
    const usage = entryUsage(entry);
    if (usage === undefined) continue;
    cost += usage.cost.total;
    input += usage.input + usage.cacheRead + usage.cacheWrite;
    output += usage.output;
    if (usage.reasoning !== undefined) {
      thinking = (thinking ?? 0) + usage.reasoning;
    } else if (usage.output > 0) {
      incompleteThinking = true;
    }
  }

  return { cost, input, output, thinking, incompleteThinking };
}

interface SessionFooter {
  directory: string;
  git: FooterGit;
  branch: string;
  labels: string[];
  statuses: ReadonlyMap<string, string>;
  model: string;
  hasReasoning: boolean;
  reasoning: string;
  percent: number;
  totals: ReturnType<typeof sessionTotals>;
  specialist?: { name: string; role: string; activity: string };
}

export function renderSessionFooter(width: number, theme: Theme, session: SessionFooter): string[] {
  if (width <= 2) return [];
  const { directory, git, statuses, branch, labels, specialist } = session;
  const { cost, input, output, thinking, incompleteThinking } = session.totals;
  const bead = clean(statuses.get(FooterStatus.Bead) ?? "");
  const plan = z.enum(LeadMode).safeParse(statuses.get(FooterStatus.Plan));
  const mode = plan.success ? modeGlyph[plan.data] : undefined;

  const model = footerModelLabel(clean(session.model));
  const usage = session.percent;
  const level = reasoningLevelSchema.safeParse(session.reasoning);
  const activeEffort = session.hasReasoning && level.success ? level.data : undefined;
  const effortColor =
    activeEffort === undefined || activeEffort === ReasoningLevel.Off
      ? (text: string) => theme.fg("muted", text)
      : theme.getThinkingBorderColor(activeEffort);
  const inner = width - 2;
  const isSage = usesThemeBase(theme.name, sage.name);
  const symbols = isSage ? sageSymbols : defaultSymbols;
  const marker = git.linked === true ? `${indieGlyph} ${symbols.linkedWorktree}` : indieGlyph;
  const truncatedPathOverhead = visibleWidth(marker) + 2;
  const pathWidth = visibleWidth(`${marker} ${directory}`);
  const minimumPath = Math.min(pathWidth, inner, Math.max(8, Math.floor(inner / 4)));
  const modelBudget = Math.max(0, inner - minimumPath - 1);
  const morrisStatus = clean(statuses.get(FooterStatus.Morris) ?? "");
  const workspaceStatus = clean(statuses.get(FooterStatus.Workspace) ?? "");
  const attendance = statuses.get(FooterStatus.Attendance);
  const unattendedStatus = morrisStatus !== "" && attendance === AttendanceLabel.Unattended ? attendance : "";
  const agentCount = clean(statuses.get(FooterStatus.Agents) ?? "");
  const agentStatus = agentCount === "" ? "" : theme.fg("syntaxType", `${agentGlyph} ${agentCount}`);
  const role =
    specialist &&
    model.toLowerCase() !== specialist.role.toLowerCase() &&
    !specialist.name.toLowerCase().split(/[_-]/u).includes(specialist.role.toLowerCase())
      ? " " + specialist.role
      : "";
  const identity = specialist
    ? theme.fg(
        "syntaxType",
        truncateToWidth(
          "↳ " + theme.bold(specialist.name) + role,
          Math.max(1, modelBudget - visibleWidth(agentStatus) - 2),
        ),
      )
    : "";
  const statusWidth = [identity, workspaceStatus, unattendedStatus, morrisStatus, agentStatus].reduce(
    (width, status) => width + (status === "" ? 0 : visibleWidth(status) + visibleWidth(separator)),
    0,
  );
  const modelLabel = truncateToWidth(model, Math.max(0, modelBudget - statusWidth));
  let remaining = Math.max(0, modelBudget - visibleWidth(modelLabel));
  const fit = (value: string): string => {
    const cells = visibleWidth(value) + visibleWidth(separator);
    if (value === "" || cells > remaining) return "";
    remaining -= cells;
    return value;
  };

  const badge = fit(identity);
  const reopen = fit(workspaceStatus);
  const unattended = fit(unattendedStatus);
  const morris = fit(morrisStatus);
  const agents = fit(agentStatus);
  const context = fit(
    usage > 0 ? theme.fg("syntaxFunction", `${symbols.contextUsage} ${Math.round(usage).toString()}%`) : "",
  );
  const idleText = labels.join("   ");
  const status = idleText === "" ? "" : fit(theme.fg("syntaxType", idleText));
  const overflow =
    status !== "" ? [] : labels.map((text) => theme.fg("syntaxType", truncateToWidth(" " + text, width, "…", true)));
  const activity =
    specialist && specialist.activity !== ""
      ? fit(theme.fg("muted", truncateToWidth(specialist.activity, Math.max(0, remaining - 1))))
      : "";
  const pr = fit(
    git.pullRequest === undefined
      ? ""
      : theme.fg("accent", githubLink(git.pullRequest, true, symbols.pullRequest) ?? ""),
  );
  const thinkingCount = thinking === undefined ? "—" : `${incompleteThinking ? "≥" : ""}${tokenCount.format(thinking)}`;
  const tokens =
    input === 0 && output === 0 && thinking === undefined
      ? ""
      : fit(
          [
            theme.fg("syntaxType", `↑ ${tokenCount.format(input)}`),
            theme.fg("success", `↓ ${tokenCount.format(output)}`),
            effortColor(`(${thinkingTokenGlyph} ${thinkingCount})`),
          ].join(separator),
        );
  const price = fit(cost > 0 ? theme.fg("warning", cost < 0.01 ? "<$0.01" : `~$${cost.toFixed(2)}`) : "");
  const counts = git.changes;
  const stats = !counts
    ? ""
    : [
        counts.files > 0 ? theme.fg("accent", `${symbols.changedFiles} ${counts.files.toString()}`) : "",
        counts.added > 0 ? theme.fg("success", `${symbols.addedLines} ${counts.added.toString()}`) : "",
        counts.removed > 0 ? theme.fg("error", `${symbols.removedLines} ${counts.removed.toString()}`) : "",
        counts.untracked > 0 ? theme.fg("warning", `${symbols.untrackedFiles} ${counts.untracked.toString()}`) : "",
      ]
        .filter((part) => part !== "")
        .join(" ");
  const changes = fit(stats);
  const effort = activeEffort === undefined ? "" : reasoningGlyph[activeEffort];
  const reasoningLevel = fit(effort === "" ? "" : effortColor(effort));
  const task = fit(
    bead === ""
      ? ""
      : [!mode ? "" : theme.fg(mode[1], symbols[mode[0]]), theme.bold(theme.fg("text", bead))]
          .filter((part) => part !== "")
          .join(" "),
  );
  const branchLabel = fit(branch === "" ? "" : theme.fg("syntaxType", `${symbols.branch} ${branch}`));
  const reservedStatus = morrisStatus === "" ? primaryStatus : morrisPrimaryStatus;
  const secondary = [...statuses].flatMap(([key, value]) =>
    reservedStatus.has(key) || value.trim() === "" ? [] : [fit(value)],
  );
  const left = [task, morris, unattended, reopen, branchLabel, badge, activity, changes, pr, ...secondary]
    .filter((part) => part !== "")
    .join(separator);
  const right = [status, agents, theme.fg("accent", modelLabel), reasoningLevel, context, tokens, price]
    .filter((part) => part !== "")
    .join(separator);
  const pathRoom = Math.min(pathWidth, minimumPath + remaining);
  const visibleMarker = truncateToWidth(marker, pathRoom, "");
  const pathLabel =
    pathRoom >= pathWidth
      ? `${marker} ${directory}`
      : pathRoom >= truncatedPathOverhead
        ? `${marker} …${sliceByColumn(directory, Math.max(0, visibleWidth(directory) - pathRoom + truncatedPathOverhead), pathRoom - truncatedPathOverhead, true)}`
        : visibleMarker;
  const path = theme.fg("accent", visibleMarker) + theme.fg("text", pathLabel.slice(visibleMarker.length));
  const metadata = left === "" ? "" : separator + left;
  const gap = " ".repeat(Math.max(0, inner - visibleWidth(path + metadata + right)));
  if (!isSage) return [...overflow, theme.bg("userMessageBg", ` ${path}${metadata}${gap}${right} `)];
  const variables = configuredThemeVariables(theme);
  const footer =
    variables === undefined
      ? sageFooter
      : {
          background: parseColor(variables["footerBg"] ?? sage.vars.footerBg),
          directoryBackground: parseColor(variables["footerDirectoryBg"] ?? sage.vars.footerDirectoryBg),
          modelBackground: parseColor(variables["footerModelBg"] ?? sage.vars.footerModelBg),
        };
  const middle = metadata + gap;
  // Dividers take the place of whitespace already reserved by the layout.
  const showDirectoryDivider = pathLabel !== "" && middle.startsWith(" ");
  const body = showDirectoryDivider ? middle.slice(1) : middle;
  const hasModel = visibleWidth(right) > 0;
  const showModelDivider = hasModel && body.endsWith(" ");
  const directoryStatus = theme.style(` ${path}`, {
    bg: showDirectoryDivider ? footer.directoryBackground : footer.background,
  });
  const directoryDivider = showDirectoryDivider
    ? theme.style(symbols.directoryDivider, { fg: footer.directoryBackground, bg: footer.background })
    : "";
  const metadataStatus = theme.style(showModelDivider ? body.slice(0, -1) : body, { bg: footer.background });
  const modelDivider = showModelDivider
    ? theme.style(symbols.modelDivider, { fg: footer.modelBackground, bg: footer.background })
    : "";
  const modelStatus = theme.style(`${right} `, {
    bg: hasModel ? footer.modelBackground : footer.background,
  });
  return [...overflow, directoryStatus + directoryDivider + metadataStatus + modelDivider + modelStatus];
}
