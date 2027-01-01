import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { ReasoningLevel } from "../config.ts";
import sageUI from "../resources/sage-terminal-ui.json" with { type: "json" };

export const agentGlyph = "✧";
export const reasoningGlyph = {
  [ReasoningLevel.Off]: sageUI.symbols["model.reasoning.off"],
  [ReasoningLevel.Minimal]: sageUI.symbols["model.reasoning.minimal"],
  [ReasoningLevel.Low]: sageUI.symbols["model.reasoning.low"],
  [ReasoningLevel.Medium]: sageUI.symbols["model.reasoning.medium"],
  [ReasoningLevel.High]: sageUI.symbols["model.reasoning.high"],
  [ReasoningLevel.ExtraHigh]: sageUI.symbols["model.reasoning.extra_high"],
  max: sageUI.symbols["model.reasoning.extra_high"],
} satisfies Record<ModelThinkingLevel, string>;

const modelVariantGlyph = new Map([
  ["sol", "\uE30D"],
  ["luna", "\uF186"],
  ["terra", "\uF0AC"],
  ["astra", "\uF005"],
]);

export function compactModelLabel(id: string): string {
  const [, gpt, reasoning, variant] =
    /^(?:openai\.)?(?:gpt-(\d+(?:\.\d+)?o?)|(o\d+))(?:-([a-z0-9][a-z0-9-]*))?$/u.exec(id) ?? [];
  const version = gpt ?? reasoning;
  if (version === undefined) {
    return id;
  }

  const name =
    variant === undefined
      ? ""
      : (modelVariantGlyph.get(variant) ?? `${variant.charAt(0).toUpperCase()}${variant.slice(1)}`);
  return name === "" ? `⊛ ${version}` : `⊛ ${version} ${name}`;
}

export enum FooterStatus {
  Bead = "pi-bead",
  Plan = "pi-plan",
  Agents = "indie:agents",
  Copydesk = "indie:copydesk",
  Attendance = "studio:attendance",
  Morris = "indie:morris",
  Workspace = "indie:morris-workspace",
}

export const AttendanceLabel = {
  Attended: "Attended",
  Unattended: "Unattended",
} as const;

export const morrisLabel = "¶ Morris";
