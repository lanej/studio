import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const execute = promisify(execFile);

// Restore a handed-off lead without dispatching any workers.
export async function taskPanelSession(
  project: string,
  env: NodeJS.ProcessEnv,
  source: unknown,
  task: string,
  message = "Inspect approved work",
): Promise<string> {
  const script = `
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { Discoveries } from './discovery/store.ts';
import { runtimeProjectSchema } from './config.ts';
import { draftSchema, planDigest } from './planning/plan.ts';
const [project, sourceJson, task, message] = process.argv.slice(1);
const source = JSON.parse(sourceJson);
const session = SessionManager.create(project);
const store = new Discoveries();
const record = store.create(project, session.getSessionId(), 'Handed-off work');
const draft = draftSchema.parse({summary: message, tasks: [{key: 'work', title: message, description: message, acceptance: 'Reviewed'}]});
const target = runtimeProjectSchema.parse({root: record.project, source, base: 'main', beadsWorkspace: record.project, beadsDatabase: 'fixture'});
store.change(record.id, row => {
  row.leadPlan.draft = draft;
  row.approved = planDigest(draft);
  row.graph = {work: task};
  row.handoff = {operation: crypto.randomUUID(), revision: row.revision, digest: row.approved, phase: 'complete', target: {...target, id: source.projectId}};
});
store.close();
session.appendMessage({role:'user', content:message, timestamp:Date.now()});
session.appendCustomEntry('studio:discovery', {id:record.id, project:record.project});
console.log(session.getSessionFile());
`;

  return (
    await execute(
      process.execPath,
      ["--no-env-file", "-e", script, project, JSON.stringify(source), task, message],
      {
        cwd: root,
        env,
        timeout: 30_000,
      },
    )
  ).stdout.trim();
}
