import type { GuidancePolicy } from "@lanej/indie/config.ts";
import { z } from "zod";
import { relativePath, type Document, type Snapshot } from "./snapshot.ts";

export type Role = "worker" | "reviewer";
export interface Entry extends Document {
  scope: string;
  reason: "instruction" | "router" | "required" | "optional" | "reference";
  name?: string;
  description?: string;
  source: "project" | "shared";
}
export interface Selection {
  entries: Entry[];
  omitted: { scope: string; name: string; reason: string }[];
}

const candidates = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
const delivery = new Set([
  "ship",
  "pull-request",
  "publisher",
  "pr-writer",
  "pr-description",
  "octo-manager",
  "gh-pr-stack",
]);
const installed = z.object({
  installed: z.object({
    version: z.literal(1),
    skill_storage: z.enum(["copied", "linked"]).optional(),
    skills: z.array(z.string().regex(/^[a-z0-9-]+$/u)).max(64),
    skill_versions: z.record(z.string(), z.string().min(1)),
  }),
});

function parents(path: string, directories: Set<string>): string[] {
  if (path === "") return [""];
  const parts = relativePath(path).split("/");
  if (parts.length > 64) throw new Error("Guidance path exceeds 64 levels");
  // A directory grant may cover future files. Include its own instructions.
  if (!directories.has(path)) parts.pop();
  const scopes = [""];
  let prefix = "";
  for (const part of parts) {
    prefix += part + "/";
    scopes.push(prefix);
  }
  return scopes;
}

function skillDescription(doc: Document, name: string) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(doc.text)?.[1];
  // Read only scalar metadata. Never interpret tags, hooks, templates or commands.
  const scalar = (key: string) => {
    const matches = header?.split(/\r?\n/u).filter((line) => line.startsWith(key + ":"));
    if (matches?.length !== 1) return undefined;
    return matches[0]
      ?.slice(key.length + 1)
      .trim()
      .replace(/^["']|["']$/gu, "");
  };
  const description = scalar("description");
  if (!description || scalar("name") !== name) throw new Error(`Invalid skill metadata in ${doc.path}`);
  return description.slice(0, 512);
}

export function resolver(tree: Snapshot, policy: GuidancePolicy, shared?: Snapshot) {
  const profiles = new Map<string, Set<string>>();
  const rules = policy.rules.map((rule) => ({ ...rule, glob: new Bun.Glob(rule.match) }));
  const directories = new Set<string>();
  const folders = new Set<string>();
  for (const path of tree.files.keys()) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) folders.add(path.slice(0, i));
    if (candidates.includes(path.slice(path.lastIndexOf("/") + 1)))
      directories.add(path.slice(0, path.lastIndexOf("/") + 1));
  }
  async function select(role: Role, rawPaths: readonly string[]): Promise<Selection> {
    const selected = new Map<string, Entry>();
    const omitted: Selection["omitted"] = [];
    const checked = new Set<string>();
    function add(entry: Entry) {
      const id = entry.source + ":" + entry.path;
      const prior = selected.get(id);
      if (!prior || (prior.reason === "optional" && entry.reason === "required")) selected.set(id, entry);
      if (selected.size > 128) throw new Error("More than 128 guidance entries apply. Narrow the task scope.");
    }
    async function skill(scopes: string[], name: string, required: boolean) {
      if (delivery.has(name)) throw new Error(`Delivery skill ${name} cannot be enabled for managed roles`);
      let source: Entry["source"] = "project";
      let catalog = tree;
      let path: string | undefined;
      let scope = "";
      for (const prefix of [...scopes].reverse()) {
        const found = [".agents", ".pi"]
          .map((dir) => `${prefix}${dir}/skills/${name}/SKILL.md`)
          .find((file) => tree.files.has(file));
        if (found) {
          path = found;
          scope = prefix;
          break;
        }
      }
      if (!path && shared && policy.shared?.[role].includes(name)) {
        path = `ai/skills/${name}/SKILL.md`;
        catalog = shared;
        source = "shared";
      }
      if (!path) throw new Error(`Missing skill ${name} for ${scopes.at(-1) || "."}`);
      const existing = selected.get(source + ":" + path);
      if (existing) {
        if (required && existing.reason === "optional") existing.reason = "required";
        return;
      }
      const doc = await catalog.read(path);
      const description = skillDescription(doc, name);
      add({ ...doc, scope, source, reason: required ? "required" : "optional", name, description });
      const folder = path.slice(0, -"SKILL.md".length) + "references/";
      for (const ref of catalog.files.keys()) {
        if (!ref.startsWith(folder) || !ref.endsWith(".md")) continue;
        if (selected.has(source + ":" + ref)) continue;
        if (selected.size >= 128) throw new Error("Narrow the skill reference selection");
        try {
          add({ ...(await catalog.read(ref)), scope, source, reason: "reference", name });
        } catch {
          omitted.push({ scope, name: ref, reason: "Unavailable reference" });
          if (omitted.length > 64) throw new Error("Too many unavailable guidance references");
        }
      }
    }
    async function instructions(scope: string) {
      if (checked.has(scope)) return;
      checked.add(scope);
      const path = candidates.map((name) => scope + name).find((file) => tree.files.has(file));
      if (!path) return;
      const doc = await tree.read(path);
      add({ ...doc, scope, source: "project", reason: "instruction" });
      if (path !== scope + "AGENTS.override.md" || !doc.text.startsWith("<!-- Generated by source-code;")) return;
      const authored = scope + "AGENTS.md";
      if (tree.files.has(authored)) add({ ...(await tree.read(authored)), scope, reason: "router", source: "project" });
      const policyDoc = await tree.read(scope + ".agents/source-code.md");
      add({ ...policyDoc, scope, reason: "router", source: "project" });
      const config = await tree.read(scope + "source-code.toml");
      let profile;
      try {
        profile = installed.parse(Bun.TOML.parse(config.text)).installed;
      } catch {
        throw new Error(`Invalid installed profile at ${config.path}`);
      }
      if (profile.skill_storage === "linked") {
        throw new Error(
          `Linked Source Code skills at ${scope || "."} require a live checkout. Commit a copied profile before enabling managed guidance.`,
        );
      }
      const names = new Set(profile.skills);
      if (
        !names.has("source-code-lifecycle") ||
        names.size !== profile.skills.length ||
        names.size !== Object.keys(profile.skill_versions).length ||
        profile.skills.some(
          (name) => !profile.skill_versions[name] || !tree.files.get(`${scope}.agents/skills/${name}/SKILL.md`),
        )
      ) {
        throw new Error(`Incomplete installed Source Code profile at ${scope || "."}`);
      }
      profiles.set(scope, names);
      await skill([scope], "source-code-lifecycle", true);
    }
    const paths = [...new Set(rawPaths)].sort();
    if (paths.length > 4096) throw new Error("Guidance selection exceeds 4,096 paths");
    const requests = new Map<string, { scopes: string[]; name: string; required: boolean }>();
    for (const path of paths.length ? paths : [""]) {
      const scopes = parents(path, folders);
      for (const scope of scopes) await instructions(scope);
      const request = (name: string, required: boolean) => {
        const id = `${scopes.at(-1)}:${name}`;
        if (required || !requests.has(id)) requests.set(id, { scopes, name, required });
        if (requests.size > 512) throw new Error("Narrow the skill selection to 512 scoped matches");
      };
      const profile = [...scopes].reverse().find((s) => profiles.has(s));
      if (profile !== undefined) {
        const lang = language(path);
        if (lang && profiles.get(profile)?.has(lang)) request(lang, true);
      }
      for (const rule of rules) {
        if ((rule.role === "both" || rule.role === role) && rule.glob.match(path)) {
          for (const name of rule.required) request(name, true);
          for (const name of rule.optional) request(name, false);
        }
      }
    }
    for (const { scopes, name, required } of requests.values()) {
      try {
        await skill(scopes, name, required);
      } catch (error) {
        if (required) throw error;
        omitted.push({ scope: scopes.at(-1) ?? "", name, reason: "Optional skill unavailable" });
      }
    }
    return { entries: [...selected.values()], omitted };
  }
  return { select, scopes: [...directories].sort() };
}

function language(path: string) {
  if (path.endsWith(".go")) return "go";
  if (/\.[cm]?tsx?$/u.test(path)) return "typescript";
  if (/\.[cm]?jsx?$/u.test(path)) return "javascript";
  if (path.endsWith(".rs")) return "rust";
  if (path.endsWith(".py")) return "python";
  return undefined;
}
