import assert from "node:assert/strict";
import { sageCaptureTheme, type CaptureTheme } from "./capture-theme.ts";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify, parseArgs } from "node:util";
import { Database } from "bun:sqlite";
import { z } from "zod";
import { discoverySchema } from "../discovery/model.ts";
import { draftSchema } from "../planning/plan.ts";
import { SpecStatus, specDraft } from "../socrates/spec.ts";
import {
  READ_TOOL,
  completionSchema,
  documentReadResult,
  documentRevision,
  messageText,
  type CompletionRequest,
} from "./socrates_fixture.ts";
import { TerminalScreen } from "./terminal-screen.ts";
import { ZellijPty } from "./zellij-pty.ts";
import { ZellijTerminal, type Pane } from "./zellij-terminal.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const execute = promisify(execFile);
const seed = `
import { Discoveries } from './discovery/store.ts';
import { SpecStatus } from './socrates/spec.ts';
import { coveragePropertyCatalog } from './socrates/assessment.ts';
import { SessionManager } from '@earendil-works/pi-coding-agent';
const project = process.argv[1];
const session = SessionManager.create(project);
const store = new Discoveries();
const record = store.create(project, session.getSessionId(), 'Native document workspace');
store.change(record.id, row => {
  row.specification = {
    status: SpecStatus.Interrogating, version: 1, acceptedRevision: row.revision,
    draft: {
      objective: 'Inspect the complete proposal in Neovim.',
      scope: ['Specification and plan editing', 'Selection feedback with outcomes'],
      requirements: [{id: 'R1', outcome: 'Keep the full document beside Studio chat.',
        acceptance: 'Saving updates the draft without approving it.'}],
      decisions: [{id: 'D1', decision: 'Keep approval in Studio.', basis: 'decided',
        evidence: 'Explicit operator instruction', disposition: 'resolved', uncertainty: 'None'},
        {id: 'D2', decision: 'Choose who may merge the proposed pull request.', basis: 'observed',
         evidence: 'The operator is reviewing merge authority.', disposition: 'open',
         uncertainty: 'Awaiting the operator merge decision.'}],
      deliveryPolicy: {decisionId: 'D2', pullRequests: 'per-bead', merge: 'project-policy'},
      blockingQuestions: [],
      coverage: {domains: ['engineering'], assessments: coveragePropertyCatalog
        .filter(({domain}) => domain === 'universal' || domain === 'engineering')
        .map(({id, label}) => ({propertyId: id, status: 'satisfied',
          reason: 'The native document fixture exercises ' + label + '.'}))}
    }
  };
  row.leadPlan.draft = {summary: 'Deliver the document editing loop.', pullRequestMerge: 'project-policy', tasks: [
    {key: 'bridge', title: 'Connect the editor', description: 'Bind editable documents to their Studio conversation.',
     acceptance: 'The full plan survives a save.', requirements: ['R1'], owns: ['documents'],
     blockedBy: [], delivery: 'pull-request'} ]};
});
session.appendMessage({role:'user',content:'Inspect this proposal with me.',timestamp:Date.now()});
session.appendCustomEntry('studio:discovery', {id:record.id,project,session:session.getSessionId()});
console.log(JSON.stringify({id:record.id,session:session.getSessionFile()}));
store.close();
`;
const init = `
vim.g.documents_fixture_init = 'configuration preserved'
vim.g.maplocalleader = ","
vim.opt.swapfile = false
vim.opt.shadafile = 'NONE'
vim.opt.termguicolors = true
vim.opt.laststatus = 2
vim.opt.number = true
vim.opt.showmode = false
vim.opt.shortmess:append('I')
vim.cmd('colorscheme habamax')
vim.fn.serverstart(vim.env.HOME .. '/nvim.sock')
vim.fn.writefile({vim.json.encode({socket=vim.env.HOME .. '/nvim.sock',pid=vim.fn.getpid()})}, vim.env.HOME .. '/nvim.json')
`;

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const saveJson = async (path: string, value: unknown): Promise<void> => {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
};
const normalized = (value: string) => value.replace(/\s+/gu, " ");
const feedbackRecord = z.looseObject({
  requestId: z.string(),
  state: z.string(),
  selectedText: z.string(),
  range: z.object({ startLine: z.number(), endLine: z.number() }),
  responseId: z.string().optional(),
  changes: z.array(z.looseObject({ range: z.object({ startLine: z.number() }) })).optional(),
  summary: z.string().optional(),
});

function records<T>(
  state: string,
  table: "discoveries" | "document_feedback",
  schema: z.ZodType<T>,
): T[] {
  const path = join(state, table === "discoveries" ? "discoveries.sqlite" : "documents.sqlite");
  if (!existsSync(path)) {
    return [];
  }

  const db = new Database(path, { readonly: true });
  try {
    return db
      .query<{ record: string }, []>(`SELECT record FROM ${table} ORDER BY rowid`)
      .all()
      .map(({ record }) => schema.parse(JSON.parse(record)));
  } finally {
    db.close();
  }
}

function fixtureProvider(state: string) {
  const requests: unknown[] = [];
  const errors: string[] = [];

  function answer(request: CompletionRequest) {
    const messages = request.messages;
    const latest = messages.findLastIndex(({ role }) => role === "user");
    const latestMessage = messages[latest];
    assert.ok(latestMessage, "Expected a user turn");
    const prompt = messageText(latestMessage);
    const match = /Studio document feedback ([^\s]+)/u.exec(prompt);
    const requestId = match?.[1];
    const text = (content: string) => ({ role: "assistant", content });
    const call = (name: string, input: unknown) => ({
      role: "assistant",
      tool_calls: [
        {
          index: 0,
          id: `fixture-${randomUUID()}`,
          type: "function",
          function: { name, arguments: JSON.stringify(input) },
        },
      ],
    });
    if (match === null && !prompt.startsWith("Reassess the edited document properties")) {
      if (prompt.includes("Check the closed editor lifecycle")) {
        return text("The editor remains closed until you explicitly open documents.");
      }

      if (prompt.includes("The operator froze the Morris specification")) {
        return text(
          "The specification is frozen. The existing implementation plan remains ready for review.",
        );
      }

      errors.push("The native agent did not receive selection feedback");
      return text("Missing bound feedback.");
    }

    const calls = messages
      .slice(latest + 1)
      .flatMap((message) => message.tool_calls ?? [])
      .map((item) => item.function.name);
    const explanationOnly = prompt.includes("explanation only");
    if (!explanationOnly && !calls.includes("draft_specification")) {
      const reading = documentReadResult(messages);
      if (reading === undefined) {
        assert.ok(
          request.tools?.some((tool) => tool.function.name === READ_TOOL) === true,
          "Missing document read tool",
        );
        return call(READ_TOOL, {});
      }

      const draft = specDraft.parse(
        records(state, "discoveries", discoverySchema)[0]?.specification?.draft,
      );
      if (requestId !== undefined) {
        const requirement = draft.requirements[0];
        assert.ok(requirement);
        requirement.acceptance = prompt.includes("conflict check")
          ? "Preserve local unsaved edits while incoming changes await reconciliation."
          : "Saving updates Studio; explicit Studio review alone freezes the specification.";
      }

      return call("draft_specification", {
        ...draft,
        expectedRevision: documentRevision(reading, "specification"),
      });
    }

    if (requestId !== undefined && !calls.includes("document_feedback_outcome")) {
      return call("document_feedback_outcome", {
        requestId,
        summary: explanationOnly ? "Kept approval in Studio." : "Clarified the acceptance check.",
      });
    }

    return text(
      requestId === undefined
        ? "Property assessments now cover the edited specification and plan; freeze remains an explicit Studio action."
        : explanationOnly
          ? "Approval stays in Studio so saving a draft cannot authorize execution. No document edits were needed."
          : "I clarified the acceptance check. The full explanation stays here in Studio chat.",
    );
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(input) {
      try {
        const body: unknown = await input.json();
        requests.push(body);
        const request = completionSchema.parse(body);
        const delta = answer(request);
        const chunk = {
          id: "documents-fixture",
          object: "chat.completion.chunk",
          created: 1,
          model: "tiny",
          choices: [
            { index: 0, delta, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" },
          ],
        };

        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        });
      } catch (error) {
        errors.push(String(error));
        return new Response(String(error), { status: 500 });
      }
    },
  });
  return { server, requests, errors };
}

function companion(panes: readonly Pane[], before: Pane, studio: number): number {
  const lead = panes.find((pane) => pane.id === studio);
  const editor = panes.find((pane) => pane.id !== studio);
  assert.ok(lead && editor && panes.length === 2, JSON.stringify(panes));
  assert.ok(editor.is_floating, "The document pane is tiled");
  for (const [origin, extent] of [
    ["pane_x", "pane_columns"],
    ["pane_y", "pane_rows"],
  ] as const) {
    const offset = 2 * (editor[origin] - lead[origin]) + editor[extent] - lead[extent];
    assert.ok(
      Math.abs(offset) <= 2,
      `Document pane is off center on ${origin}: ${String(offset / 2)} cells`,
    );
  }
  assert.ok(lead.is_focused, "Opening documents stole Studio focus");
  for (const key of [
    "pane_content_x",
    "pane_content_y",
    "pane_content_columns",
    "pane_content_rows",
  ] as const) {
    assert.equal(lead[key], before[key], `Opening documents changed ${key}`);
  }
  return editor.id;
}

class Capture {
  private columns = 144;
  constructor(
    private readonly terminal: ZellijTerminal,
    private readonly output: string | undefined,
    private readonly theme: CaptureTheme,
  ) {}

  async resize(columns: number): Promise<void> {
    this.columns = columns;
    await this.terminal.pty.resize(columns);
  }

  async save(name: string): Promise<void> {
    if (this.output === undefined) {
      return;
    }

    const prefix = join(this.output, `documents-${name}`);
    await writeFile(`${prefix}.ansi`, this.terminal.pty.output);
    const screen = new TerminalScreen(this.columns, 32);
    const panes = (await this.terminal.terminals()).sort(
      (a, b) => Number(a.is_floating) - Number(b.is_floating),
    );
    try {
      for (const [index, pane] of panes.entries()) {
        const raw = await this.terminal.capture(pane.id, { ansi: true });
        await writeFile(`${prefix}-pane-${String(index)}.ansi`, raw);
        if (pane.pane_content_columns === 0 || pane.pane_content_rows === 0) {
          continue;
        }

        const view = new TerminalScreen(pane.pane_content_columns, pane.pane_content_rows);
        try {
          await view.feed(raw.replace(/\r?\n/gu, "\r\n"));
          screen.place(view, pane.pane_content_x, pane.pane_content_y);
        } finally {
          view.dispose();
        }
      }
      await saveJson(`${prefix}-geometry.json`, panes);
      await writeFile(`${prefix}.txt`, `${screen.display.join("\n")}\n`);
      await screen.writePng(`${prefix}.png`, {}, this.theme);
    } finally {
      screen.dispose();
    }
  }
}

async function journey(
  home: string,
  env: NodeJS.ProcessEnv,
  nvim: string,
  session: string,
  terminal: ZellijTerminal,
  capture: Capture,
  provider: ReturnType<typeof fixtureProvider>,
  output: string | undefined,
): Promise<void> {
  const pty = terminal.pty;
  await terminal.until(
    "isolated Zellij shell",
    async () => (await terminal.terminals()).length !== 0,
  );
  await terminal.until(
    "isolated shell or first-run welcome",
    () => pty.output.includes("Welcome to Zellij") || pty.output.includes("documents-ready>"),
  );
  await pty.pty.pump(500);
  if (pty.output.includes("Welcome to Zellij")) {
    await pty.send("\x03");
  }

  let [lead] = await terminal.terminals();
  assert.ok(lead, "Missing Studio pane");
  const studio = lead.id;
  const command = [
    join(root, "scripts/indie"),
    "lead",
    "--",
    "--offline",
    "--no-mcp",
    "--model",
    "fixture/tiny",
    "--tui-mode",
    "fullscreen",
    "--session",
    session,
  ]
    .map(quote)
    .join(" ");
  const launchOutputStart = pty.output.length;
  await terminal.send(studio, `cd ${quote(join(home, "project"))} && exec ${command}`);
  await terminal.keys(studio, 13);
  await terminal.until("automatically opened Neovim", () => existsSync(join(home, "nvim.json")));
  await terminal.until(
    "exactly two terminal panes",
    async () => (await terminal.terminals()).length === 2,
  );
  let editor = companion(await terminal.terminals(), lead, studio);
  await terminal.until("visible floating document pane without focusing it", () =>
    pty.output.subarray(launchOutputStart).includes("Studio documents "),
  );

  const lua = async <T>(expression: string, schema: z.ZodType<T>): Promise<T> => {
    const { stdout } = await execute(
      nvim,
      [
        "--server",
        join(home, "nvim.sock"),
        "--remote-expr",
        `luaeval(${JSON.stringify(`vim.json.encode(${expression})`)})`,
      ],
      { env, timeout: 5000 },
    );
    return schema.parse(JSON.parse(stdout.trim()));
  };
  const lines = async () =>
    await lua("vim.api.nvim_buf_get_lines(0,0,-1,false)", z.array(z.string()));
  const marks = async () =>
    JSON.stringify(
      await lua(
        "vim.api.nvim_buf_get_extmarks(0,vim.api.nvim_get_namespaces().EditorDocuments,0,-1,{details=true})",
        z.unknown(),
      ),
    );
  const keys = async (pane: number, value: string): Promise<void> => {
    await terminal.keys(pane, ...Buffer.from(value));
  };
  const ex = async (value: string): Promise<void> => {
    await keys(editor, `\x1b:${value}\r`);
  };
  const documentBuffer = async (heading: string) =>
    await lua(
      `(function() for _, b in ipairs(vim.api.nvim_list_bufs()) do if vim.api.nvim_buf_is_loaded(b) and vim.tbl_contains(vim.api.nvim_buf_get_lines(b,0,-1,false),${JSON.stringify(heading)}) then return b end end return 0 end)()`,
      z.number(),
    );
  const select = async (heading: string) => {
    const buffer = await documentBuffer(heading);
    assert.ok(buffer !== 0, `Missing document heading: ${heading}`);
    await ex(`buffer ${String(buffer)}`);
  };
  const modifiable = async () => await lua("vim.bo.modifiable", z.boolean());
  const modified = async () => await lua("vim.bo.modified", z.boolean());
  const status = async () => await lua("vim.wo.winbar", z.string());
  const currentDocument = async (heading: string) =>
    (await lua("vim.api.nvim_get_current_buf()", z.number())) === (await documentBuffer(heading)) &&
    (await modifiable());
  const saved = () => {
    const record = records(join(home, "state"), "discoveries", discoverySchema)[0];
    assert.ok(record?.specification, "Expected persisted discovery specification");
    return record;
  };
  const spec = () => {
    const specification = saved().specification;
    assert.ok(specification);
    return specification;
  };
  const plan = () => draftSchema.parse(saved().leadPlan.draft);
  const feedback = () => records(join(home, "state"), "document_feedback", feedbackRecord);
  const studioShows = async (text: string) => (await terminal.capture(studio)).includes(text);
  const editorShows = async (text: string) => (await terminal.capture(editor)).includes(text);
  const initMarker = async () => await lua("vim.g.documents_fixture_init", z.string());
  const markAnswered = async (count: number) => {
    await terminal.until(`request ${String(count)} answered`, () => {
      const observed = feedback();
      return observed.length === count && observed.at(-1)?.state === "answered";
    });
    const last = feedback().at(-1);
    assert.ok(last);
    return last;
  };
  const selectLine = async (line: string) => {
    const number = (await lines()).indexOf(line) + 1;
    assert.ok(number !== 0, `Missing document line: ${line}`);
    await keys(editor, `${String(number)}GV,sc`);
    await terminal.until("selection comment prompt", async () => await editorShows("Enter send"));
    return number;
  };

  await terminal.until("full specification buffer", async () =>
    (await lines()).includes("## Objective"),
  );
  assert.equal(await initMarker(), "configuration preserved");
  assert.ok(
    (await lines()).includes("Explicit operator instruction"),
    "Full specification was truncated",
  );
  assert.ok((await documentBuffer("## Summary")) !== 0, "Full plan buffer missing");
  await terminal.until(
    "rendered active task in Studio",
    async () => await studioShows("Connect the editor"),
  );
  assert.equal(
    await studioShows("Specification"),
    false,
    "The specification belongs in the editor beside the plan",
  );
  await terminal.until("rendered full specification", async () => await editorShows("Objective"));
  await capture.save("normal");
  console.log(
    "PASS visible automatic floating pane, unchanged Studio geometry and focus, complete documents, configured Neovim init",
  );

  await terminal.focus(editor);
  for (const value of [
    String.raw`%s/Inspect the complete proposal in Neovim\./Review the complete proposal in Neovim./`,
    '%s/basis = "observed"/basis = "decided"/',
    '%s/disposition = "open"/disposition = "resolved"/',
    '%s/merge = "project-policy"/merge = "manual"/',
    String.raw`%s/Choose who may merge the proposed pull request\./Open one PR per bead and reserve merge for the operator./`,
    String.raw`%s/The operator is reviewing merge authority\./The operator chose manual merge for each proposed PR./`,
    String.raw`%s/Awaiting the operator merge decision\./None/`,
    String.raw`%s/The native document fixture exercises Verification\./The native journey checks saved state and visible editor outcomes./`,
    "write",
  ]) {
    await ex(value);
  }
  const draft = () => specDraft.parse(spec().draft);
  await terminal.until("save accepted by Studio", () => draft().objective.startsWith("Review"));
  const edited = draft();
  assert.deepEqual(edited.deliveryPolicy, {
    decisionId: "D2",
    pullRequests: "per-bead",
    merge: "manual",
  });
  assert.equal(edited.decisions[1]?.disposition, "resolved");
  assert.deepEqual(edited.coverage?.domains, ["engineering"]);
  assert.equal(edited.coverage.assessments.length, 19);
  assert.equal(
    edited.coverage.assessments.find(({ propertyId }) => propertyId === "verification")?.reason,
    "The native journey checks saved state and visible editor outcomes.",
  );
  assert.equal(spec().status, "interrogating");
  assert.equal(spec().approvalAt, undefined);
  assert.equal(saved().approved, undefined);
  await terminal.until("clean saved buffer", async () => !(await modified()));
  console.log(
    "PASS :write edits complete coverage and delivery policy without freeze or plan approval",
  );

  const objective = "Review the complete proposal in Neovim.";
  const objectiveLine = await selectLine(objective);
  await keys(editor, "Is this something we really want? Clarify the acceptance check.\r");
  const first = await markAnswered(1);
  assert.equal(first.selectedText, objective);
  assert.deepEqual(first.range, { startLine: objectiveLine, endLine: objectiveLine });
  const change = first.changes?.[0];
  assert.ok(first.responseId !== undefined && change !== undefined);
  assert.equal(first.summary, "Clarified the acceptance check.");
  await terminal.until(
    "direct document update and concise marker",
    async () =>
      (await lines()).join("\n").includes("explicit Studio review alone") &&
      (await marks()).includes("Answered"),
  );
  await capture.save("response");
  await keys(editor, ",sd");
  await terminal.until("response selector", async () => await editorShows("Copydesk comments"));
  await keys(editor, "1\r");
  await terminal.until(
    "changed location selector",
    async () => await editorShows("Changed document locations"),
  );
  await keys(editor, "1\r");
  await terminal.until(
    "jump to changed document location",
    async () =>
      (await lua("vim.api.nvim_win_get_cursor(0)[1]", z.number())) === change.range.startLine,
  );
  await capture.save("answered");
  assert.equal((await terminal.terminals()).length, 2, "Updates created a duplicate editor pane");
  console.log(
    "PASS selected text, request-bound outcome, direct update, marker and changed-location jump",
  );

  const dirty = "Local unsaved proposal survives.";
  await ex(
    String.raw`%s/Review the complete proposal in Neovim\./Local unsaved proposal survives./`,
  );
  await selectLine(dirty);
  await keys(editor, "Perform the conflict check and clarify acceptance.\r");
  await markAnswered(2);
  await terminal.until("visible dirty conflict status", async () =>
    (await status()).includes("conflict"),
  );
  assert.ok((await lines()).includes(dirty) && (await modified()));
  await ex("write");
  assert.equal(draft().objective, objective);
  await capture.save("conflict");
  await capture.resize(88);
  await ex("normal! gg");
  await capture.save("narrow");
  console.log(
    "PASS dirty edits retained; incoming update held; stale save rejected; narrow rendering captured",
  );

  await keys(editor, ",sl");
  await terminal.until(
    "reload confirmation",
    async () => await editorShows("discard local edits?"),
  );
  await keys(editor, "\r");
  await terminal.until(
    "cancelled reload retains unsaved edits",
    async () =>
      !(await editorShows("discard local edits?")) &&
      (await lines()).includes(dirty) &&
      (await modified()),
  );
  await keys(editor, ",sl");
  await terminal.until(
    "reload confirmation again",
    async () => await editorShows("discard local edits?"),
  );
  await keys(editor, "r");
  await terminal.until(
    "explicit reload resolved conflict",
    async () => !(await modified()) && !(await status()).includes("conflict"),
  );

  const beforeExplanation = saved();
  await selectLine(objective);
  await keys(editor, "Give an explanation only: why keep approval in Studio?\r");
  const explanation = await markAnswered(3);
  assert.deepEqual(explanation.changes, []);
  assert.ok(explanation.responseId !== undefined);
  const afterExplanation = saved();
  assert.ok(afterExplanation.specification && beforeExplanation.specification);
  const pending = afterExplanation.specification.pendingReview;
  assert.equal(pending?.cause, "input");
  assert.notDeepEqual(pending, beforeExplanation.specification.pendingReview);
  assert.match(JSON.stringify(pending.inputs?.at(-1)), /why keep approval in Studio\?/u);
  assert.equal(
    afterExplanation.specification.coverageRevision,
    beforeExplanation.specification.coverageRevision,
  );
  delete afterExplanation.specification.pendingReview;
  delete beforeExplanation.specification.pendingReview;
  assert.deepEqual(
    afterExplanation,
    beforeExplanation,
    "Explanation-only response mutated a document or approval",
  );
  await terminal.until("explicit no-edits response marker", async () =>
    (await marks()).includes("no document edits"),
  );
  const choice =
    feedback()
      .map(({ requestId }) => requestId)
      .sort()
      .indexOf(explanation.requestId) + 1;
  await keys(editor, ",sd");
  await terminal.until(
    "no-edits response selector",
    async () => await editorShows("Copydesk comments"),
  );
  await keys(editor, `${String(choice)}\r`);
  await terminal.until(
    "no-edits navigation result",
    async () => await editorShows("No document edits"),
  );
  await keys(editor, "\r");
  console.log("PASS explanation-only outcome preserves documents and explicitly reports no edits");

  await select("## Summary");
  await terminal.until(
    "editable plan before freeze",
    async () => await currentDocument("## Summary"),
  );
  const planDescription = "Bind editable documents to their Studio conversation.";
  assert.ok((await lines()).includes(planDescription));
  await ex(
    String.raw`%s/Deliver the document editing loop\./Deliver the proposed document editing loop./`,
  );
  await ex('%s/pullRequestMerge = "project-policy"/pullRequestMerge = "manual"/');
  await ex(
    String.raw`%s/The full plan survives a save\./The full plan and its manual merge rule survive a save./`,
  );
  await ex("write");
  await terminal.until(
    "plan policy save accepted by Studio",
    () => plan().pullRequestMerge === "manual",
  );
  assert.equal(plan().summary, "Deliver the proposed document editing loop.");
  assert.equal(plan().tasks[0]?.delivery, "pull-request");
  assert.equal(
    plan().tasks[0]?.acceptance,
    "The full plan and its manual merge rule survive a save.",
  );
  assert.equal(spec().pendingReview?.cause, "input-and-plan");
  assert.ok(saved().planSpecificationRevision !== undefined);
  assert.equal(spec().status, "interrogating");
  assert.equal(saved().approved, undefined);
  await terminal.until("plan policy buffer save acknowledged", async () => !(await modified()));
  await select("## Objective");
  await terminal.focus(studio);
  await keys(
    studio,
    "Reassess the edited document properties against the current specification and plan.\r",
  );
  await terminal.until(
    "native agent reassessed current documents",
    () => spec().coverageRevision !== undefined && spec().pendingReview === undefined,
  );
  assert.equal(spec().status, "interrogating");
  assert.equal(saved().approved, undefined);
  console.log(
    "PASS pre-freeze plan edits preserve merge policy and require native property reassessment",
  );

  await terminal.until(
    "Studio opens freeze review after reassessment",
    async () => await studioShows("Freeze specification"),
  );
  assert.equal(spec().status, "interrogating");
  for (let count = 0; count < 20 && !(await studioShows("Enter freeze spec")); count += 1) {
    await keys(studio, "\r");
  }
  await terminal.until(
    "explicit freeze action",
    async () => await studioShows("Enter freeze spec"),
  );
  await keys(studio, "\r");
  await terminal.until(
    "Studio explicitly froze specification",
    () => spec().status === SpecStatus.Frozen,
  );
  assert.ok(spec().approvalAt !== undefined);
  assert.equal(saved().approved, undefined);
  await terminal.until("frozen document protected in Neovim", async () => !(await modifiable()));
  await terminal.focus(editor);
  await select("## Summary");
  await terminal.until("editable full plan", async () => await currentDocument("## Summary"));
  assert.ok((await lines()).includes(planDescription));
  await ex(
    String.raw`%s/Deliver the proposed document editing loop\./Deliver the reviewed document editing loop./`,
  );
  await ex("write");
  const finalPlan = "Deliver the reviewed document editing loop.";
  await terminal.until("plan save accepted by Studio", () => plan().summary === finalPlan);
  assert.equal(spec().status, "frozen");
  assert.equal(saved().approved, undefined);
  assert.equal(plan().pullRequestMerge, "manual");
  assert.equal(spec().pendingReview?.cause, "plan", "Frozen plan edit bypassed reassessment");
  assert.deepEqual(provider.errors, []);
  console.log(
    "PASS explicit Studio freeze protects the specification; full plan edits save without approval",
  );

  await terminal.until("plan buffer save acknowledged", async () => !(await modified()));
  const closedPane = editor;
  const previousEditorPid = await lua("vim.fn.getpid()", z.number());
  await ex("qa");
  await terminal.until(
    "operator closed editor pane",
    async () => (await terminal.terminals()).length === 1,
  );
  assert.equal((await terminal.terminals())[0]?.id, studio);
  await keys(studio, "Check the closed editor lifecycle; leave the documents unchanged.\r");
  await terminal.until("routine Studio turn completed", async () =>
    normalized(await terminal.capture(studio)).includes("editor remains closed"),
  );
  for (let count = 0; count < 5; count += 1) {
    await pty.pty.pump(150);
    assert.equal(
      (await terminal.terminals()).length,
      1,
      "Routine refresh reopened a deliberately closed editor",
    );
  }
  await capture.resize(144);
  const configFile = join(home, "config.json");
  const config = z
    .looseObject({
      integrations: z.looseObject({
        neovim: z.looseObject({ enabled: z.boolean() }),
        zellij: z.looseObject({ promptPane: z.string().optional() }),
      }),
    })
    .parse(JSON.parse(await readFile(configFile, "utf8")));
  const openPrompt = async (layout: "tiled" | "floating") => {
    await keys(studio, "\x07");
    const pane = await terminal.until(`focused ${layout} prompt editor`, async () =>
      (await terminal.terminals()).find((item) => item.id !== studio && item.is_focused),
    );
    assert.ok(pane);
    assert.equal(pane.is_floating, layout === "floating");
    await terminal.until("Markdown draft in Neovim", async () =>
      (await terminal.capture(pane.id)).includes("Check **compatibility**"),
    );
    return pane.id;
  };
  const requests = provider.requests.length;
  await keys(studio, "## Review the plan");
  await keys(studio, "\x1b[13;5u");
  await keys(studio, "- Check **compatibility** before merging.");
  await terminal.until(
    "multiline draft in Studio",
    async () => await studioShows("Check **compatibility**"),
  );
  assert.equal(config.integrations.zellij.promptPane, undefined);
  const prompt = await openPrompt("tiled");
  assert.deepEqual(await lines(), [
    "## Review the plan",
    "- Check **compatibility** before merging.",
  ]);
  const path = await lua("vim.api.nvim_buf_get_name(0)", z.string());
  assert.ok(path.endsWith("/prompt.md"), path);
  await keys(prompt, "\x1b:call append('$', '- Run the tests.')\r");
  await terminal.until("extra line in Neovim", async () =>
    (await terminal.capture(prompt)).includes("Run the tests."),
  );
  await capture.save("prompt-tiled");
  await keys(prompt, "\x1b:wq\r");
  await terminal.until(
    "edited prompt returned to Studio",
    async () =>
      (await terminal.terminals()).length === 1 &&
      (await studioShows("Run the tests.")) &&
      !existsSync(path),
  );
  assert.equal((await terminal.terminals())[0]?.is_focused, true);
  config.integrations.zellij.promptPane = "floating";
  await saveJson(configFile, config);
  const floating = await openPrompt("floating");
  assert.deepEqual(await lines(), [
    "## Review the plan",
    "- Check **compatibility** before merging.",
    "- Run the tests.",
  ]);
  await capture.save("prompt-floating");
  await keys(floating, "\x1b:qa!\r");
  await terminal.until(
    "floating editor closed",
    async () => (await terminal.terminals()).length === 1,
  );
  assert.ok(await studioShows("Run the tests."));
  assert.equal(provider.requests.length, requests, "Closing the editor submitted the draft");
  assert.equal((await terminal.terminals())[0]?.is_focused, true);
  await keys(studio, "\x03");
  await terminal.until("draft cleared", async () => !(await studioShows("Run the tests.")));
  console.log(
    "PASS Ctrl+G opens tiled Neovim by default and honors a floating override on the next edit",
  );
  [lead] = await terminal.terminals();
  assert.ok(lead);
  await keys(studio, "/documents\r");
  await terminal.until(
    "explicit document reopen",
    async () => (await terminal.terminals()).length === 2,
  );
  editor = companion(await terminal.terminals(), lead, studio);
  await terminal.until(
    "reopened Neovim registration",
    async () => (await lua("vim.fn.getpid()", z.number())) !== previousEditorPid,
  );
  await terminal.until("current documents in reopened editor", async () =>
    (await lines()).some((line) => line === "## Objective" || line === "## Summary"),
  );
  assert.equal(await initMarker(), "configuration preserved");
  await terminal.focus(editor);
  await select("## Summary");
  await terminal.until("latest plan in reopened pane", async () =>
    (await lines()).includes(finalPlan),
  );
  assert.equal((await terminal.terminals()).length, 2);
  console.log(
    "PASS closed pane stays closed through routine refresh; /documents reopens exactly one current editor",
  );

  await ex(
    String.raw`%s/Deliver the reviewed document editing loop\./Local plan survives Studio disconnect./`,
  );
  assert.ok(await modified());
  await terminal.focus(studio);
  config.integrations.neovim.enabled = false;
  await saveJson(configFile, config);
  await keys(studio, "/reload\r");
  const disconnectedDirtyPlan = async () => {
    const screen = await terminal.capture(editor);
    if (screen.includes("Press ENTER")) {
      await keys(editor, "\r");
      return false;
    }

    return (
      screen.includes("disconnected") &&
      (await modified()) &&
      (await lines()).includes("Local plan survives Studio disconnect.")
    );
  };
  await terminal.until(
    "disconnected Neovim retains the unsaved plan after reload",
    disconnectedDirtyPlan,
  );
  await terminal.until(
    "Studio has finished reloading",
    async () => await studioShows("Reloaded keybindings, extensions, skills"),
  );
  assert.equal(
    companion(await terminal.terminals(), lead, studio),
    editor,
    "Reload replaced or resized the disconnected editor",
  );
  await keys(studio, "/quit\r");
  await terminal.until("Studio closed without closing disconnected Neovim", async () => {
    const panes = await terminal.terminals();
    return panes.length === 1 && panes[0]?.id === editor;
  });
  assert.equal(
    (await terminal.terminals())[0]?.is_floating,
    false,
    "Neovim did not take over the closing Studio pane",
  );
  await terminal.until("the dirty plan survives Studio quit", disconnectedDirtyPlan);
  assert.equal(plan().summary, finalPlan);
  const lifecycle = {
    closedPane,
    reopenedPane: editor,
    routineRefreshKeptClosed: true,
    explicitReopenCount: 1,
    studioClosedEditorSurvived: true,
    disconnectPreservedDirtyText: true,
    finalEditorStatus: await status(),
  };
  console.log(
    "PASS the disconnected floating editor and dirty text survive Studio reload and quit",
  );

  if (output !== undefined) {
    const entry = z.object({
      message: z.looseObject({ role: z.string(), toolName: z.string().optional() }).optional(),
    });
    const toolNames = new Set([READ_TOOL, "draft_specification", "document_feedback_outcome"]);
    const toolResults = (await readFile(session, "utf8"))
      .trim()
      .split("\n")
      .flatMap((line) => {
        const { message } = entry.parse(JSON.parse(line));

        return message?.role === "toolResult" &&
          message.toolName !== undefined &&
          toolNames.has(message.toolName)
          ? [message]
          : [];
      });
    await saveJson(join(output, "documents-evidence.json"), {
      provider: "deterministic local OpenAI-compatible SSE fixture; no live model",
      initMarker: await initMarker(),
      panes: await terminal.terminals(),
      requests: provider.requests.length,
      feedback: feedback(),
      finalSpecificationStatus: spec().status,
      finalPlanSummary: plan().summary,
      coverageAssessmentCount: draft().coverage?.assessments.length,
      deliveryPolicy: draft().deliveryPolicy,
      pullRequestMerge: plan().pullRequestMerge,
      planEditRequiresAssessment: spec().pendingReview !== undefined,
      planApproved: saved().approved !== undefined,
      lifecycle,
      toolResults,
      images: "RGB reconstructions from the actual terminal ANSI, not desktop screenshots",
    });
  }
}

async function run(output: string | undefined): Promise<void> {
  const binary = Bun.which("zellij");
  const nvim = Bun.which("nvim");
  assert.ok(
    binary !== null && nvim !== null,
    "Install Zellij and Neovim before running native acceptance",
  );
  const home = await mkdtemp(
    join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "st-doc-"),
  );
  let cleanupConfirmed = true;
  try {
    for (const name of ["agent", "project", "tmp", "run", ".config/zellij", ".config/nvim"]) {
      await mkdir(join(home, name), { recursive: true, mode: 0o700 });
    }
    if (output !== undefined) {
      await mkdir(output, { recursive: true });
    }

    const project = join(home, "project");
    const state = join(home, "state");
    const config = join(home, "config.json");
    const agent = join(home, "agent");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"],
      HOME: home,
      SHELL: "/bin/sh",
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      PS1: "documents-ready> ",
      TMPDIR: join(home, "tmp"),
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local/share"),
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_STATE_HOME: join(home, ".local/state"),
      XDG_RUNTIME_DIR: join(home, "run"),
      ZELLIJ_SOCKET_DIR: join(home, "run"),
      PI_CODING_AGENT_DIR: agent,
      STUDIO_CONFIG: config,
      STUDIO_STATE_DIR: state,
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
      NVIM_NOTTYFAST: "1",
      NVIM_LOG_FILE: join(home, "nvim.log"),
    };
    await writeFile(
      join(home, ".config/zellij/config.kdl"),
      'default_shell "/bin/sh"\nshow_startup_tips false\non_force_close "quit"\ndefault_layout "compact"\n',
    );
    await writeFile(join(home, ".config/nvim/init.lua"), init);
    await saveJson(config, {
      integrations: {
        zellij: { enabled: true, executable: binary },
        neovim: { enabled: true, executable: nvim },
      },
    });
    await execute("git", ["init", "--initial-branch=main", project], { env, timeout: 30000 });
    const trusted = ["--no-env-file", `--config=${join(root, "resources/bunfig.toml")}`];
    await execute(process.execPath, [...trusted, join(root, "scripts/configure.ts"), root, agent], {
      env,
      timeout: 30000,
    });
    const settings = join(agent, "settings.json");
    const values = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(readFileSync(settings, "utf8")));
    await saveJson(settings, { ...values, retry: { enabled: false, maxRetries: 0 } });
    const seeded = await execute(process.execPath, [...trusted, "-e", seed, project], {
      env,
      cwd: root,
      timeout: 30000,
    });
    const { session } = z.object({ session: z.string() }).parse(JSON.parse(seeded.stdout));
    const provider = fixtureProvider(state);
    try {
      await saveJson(join(agent, "models.json"), {
        providers: {
          fixture: {
            baseUrl: `http://127.0.0.1:${String(provider.server.port)}/v1`,
            api: "openai-completions",
            apiKey: "fixture",
            models: [{ id: "tiny" }],
          },
        },
      });
      const name = `documents-${randomUUID().replaceAll("-", "").slice(0, 10)}`;
      const pty = new ZellijPty(binary, env, name, 144);
      let terminal: ZellijTerminal | undefined;
      let primary: unknown;
      try {
        terminal = new ZellijTerminal(pty, root, env);
        const capture = new Capture(terminal, output, sageCaptureTheme);
        try {
          await journey(home, env, nvim, session, terminal, capture, provider, output);
        } catch (error) {
          await capture.save("failure").catch((captureError: unknown) => {
            console.error("Could not capture failure", captureError);
          });
          if (output !== undefined) {
            await saveJson(
              join(output, "documents-failure-requests.json"),
              provider.requests,
            ).catch((captureError: unknown) => {
              console.error("Could not capture provider requests", captureError);
            });
          }

          throw error;
        }
      } catch (error) {
        primary = error;
      } finally {
        try {
          if (terminal !== undefined) {
            await terminal.close();
          } else {
            await pty.terminate();
          }
        } catch (error) {
          cleanupConfirmed = false;
          if (primary === undefined) {
            primary = error;
          } else {
            console.error("Could not confirm isolated Zellij cleanup", error);
          }
        }
      }
      if (primary !== undefined) {
        throw primary instanceof Error
          ? primary
          : new Error("Native acceptance failed", { cause: primary });
      }
    } finally {
      await provider.server.stop(true);
    }
  } finally {
    if (cleanupConfirmed) {
      await rm(home, { recursive: true, force: true });
    } else {
      console.error(`Preserved fixture for cleanup inspection: ${home}`);
    }
  }
}

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    output: { type: "string" },
  },
});
await run(values.output === undefined ? undefined : resolve(values.output));
