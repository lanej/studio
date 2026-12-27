import { z } from "zod";
import type { GuidancePolicy } from "@lanej/indie/config.ts";
import { projectFingerprint } from "@lanej/indie/integrations/producer-api.ts";
import { projectObjectGit } from "@lanej/indie/execution/git.ts";
import { ExecutionStore } from "@lanej/indie/execution/store.ts";
import type { RuntimeProject } from "@lanej/indie/execution/target.ts";
import { snapshot, relativePath, validateText, type Document, type Snapshot } from "./snapshot.ts";
import { resolver } from "./resolve.ts";

type Shared = NonNullable<GuidancePolicy["shared"]>;
const imported = z.array(z.strictObject({ path: z.string(), oid: z.string(), text: z.string() })).max(128);

function eligible(path: string, allow: Set<string>): boolean {
  const match = /^ai\/skills\/([a-z0-9-]+)\/(?:SKILL\.md|references\/.+\.md)$/u.exec(path);
  return Boolean(match?.[1] && allow.has(match[1]));
}

async function importMarkdown(config: Shared, allow: Set<string>) {
  const source = await snapshot((args) => projectObjectGit(config.root, args), config.commit);
  const excluded = z.array(z.string()).parse(JSON.parse((await source.read("ai/skills/project-only.json")).text));
  for (const name of allow) {
    if (
      excluded.includes(name) ||
      /^paseo(?:-|$)/u.test(name) ||
      (process.platform !== "darwin" && name === "problem-definition-contract")
    ) {
      throw new Error(`Shared skill ${name} is unavailable or project-only`);
    }
  }
  const docs: Document[] = [];
  let size = 0;
  for (const path of source.files.keys()) {
    if (!eligible(path, allow)) continue;
    const doc = await source.read(path);
    size += Buffer.byteLength(doc.text);
    if (docs.length >= 128 || size > 1024 * 1024)
      throw new Error("Narrow the shared guidance import to 128 documents and 1 MiB");
    docs.push(doc);
  }
  return docs;
}

/** Import once per project and pinned allowlist. Later attempts need no dotfiles checkout. */
async function sharedSkills(projectId: string, config: Shared, directory?: string): Promise<Snapshot> {
  const allow = new Set([...config.worker, ...config.reviewer]);
  const key = projectFingerprint({ version: 1, projectId, config, platform: process.platform });
  const store = new ExecutionStore(directory);
  const files = new Map<string, string | null>();
  const documents = new Map<string, Document>();
  try {
    const cached = store.guidanceImport(key);
    const docs = cached === undefined ? await importMarkdown(config, allow) : imported.parse(cached);
    for (const doc of docs) {
      if (!eligible(relativePath(doc.path), allow) || files.has(doc.path))
        throw new Error("Unapproved shared guidance file");
      validateText(doc);
      files.set(doc.path, doc.oid);
      documents.set(doc.path, doc);
    }
    if (cached === undefined) store.saveGuidanceImport(key, docs);
  } finally {
    store.close();
  }
  return {
    files,
    async read(path) {
      const doc = documents.get(path);
      if (!doc) throw new Error(`Missing shared guidance package: ${path}`);
      return doc;
    },
  };
}

export async function projectResolver(project: RuntimeProject, commit: string, directory?: string) {
  const policy = project.guidance;
  if (!policy) throw new Error("Project guidance is disabled");
  const tree = await snapshot((args) => projectObjectGit(project.root, args), commit);
  return resolver(tree, policy, policy.shared ? await sharedSkills(project.id, policy.shared, directory) : undefined);
}
