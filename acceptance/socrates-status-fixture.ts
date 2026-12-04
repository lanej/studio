import { z } from "zod";
import { seedSession } from "./pi-terminal-fixture.ts";

export const initialPrompt = "Let me inspect this proposal while keeping our conversation open.";
export const scopeGap = "The lead and its dock share a draft. Decide whether another session sees those changes.";
export const riskGap = "Results are tagged by project. Verify a delayed poll cannot update a different session.";
export const verificationGap = "Question and resume are covered. Check how revising R1 affects the evidence.";
export const harmonyGap =
  "The dock and inspector read the same draft. Confirm they flag the same property after a revision.";
export const csvStart = "Fullscreen CSV fixture ready.";
const statusDraft = z
  .object({
    coverage: z
      .object({
        assessments: z.array(z.object({ propertyId: z.string(), status: z.string(), reason: z.string() }).loose()),
      })
      .loose(),
    decisions: z.array(z.object({ id: z.string() }).loose()),
  })
  .loose();
const statusSchema = z.object({
  covered: z.string(),
  question: z.string(),
  legacy: z.string(),
  approved: z.string(),
  session: z.string(),
  planOnlySession: z.string(),
  csvSession: z.string(),
  inProgress: statusDraft,
  readyDraft: statusDraft,
  graphDraft: z.object({ tasks: z.array(z.object({ key: z.string() }).loose()) }).loose(),
  beads: z.record(z.string(), z.object({ status: z.string() }).loose()),
});

export async function seedSocrates(project: string, env: NodeJS.ProcessEnv, sourceUrl: string, beadsProject: string) {
  return statusSchema.parse(
    JSON.parse(
      await seedSession(
        `
import { Discoveries } from './discovery/store.ts';
import { SpecStatus } from './socrates/spec.ts';
import { coverageToken, specificationToken } from './socrates/assessment.ts';
import { draftSchema,planDigest } from './planning/plan.ts';
import { runtimeProjectSchema } from './config.ts';
import { SessionManager } from '@earendil-works/pi-coding-agent';
const store = new Discoveries();
const draft = {
  objective: 'Make specification readiness visible', scope: ['Socrates status and evidence'],
  requirements: [{id:'R1', outcome:'Show property assessments', acceptance:'Inspect evidence while preserving question state'}],
  decisions: [{id:'D1', decision:'Choose the verification boundary', basis:'observed', evidence:'Operator request', disposition:'open', uncertainty:'Need the narrowest useful check'}],
  blockingQuestions: [],
  coverage: {domains:[], focus:'verification', assessments:[
    {propertyId:'problem-first',status:'satisfied',reason:'The operator cannot see which properties remain unresolved.'},
    {propertyId:'clarity',status:'satisfied',reason:'Assessment and activity are separate observations.'},
    {propertyId:'verification',status:'partial',reason:${JSON.stringify(verificationGap)}},
    {propertyId:'harmony',status:'open',reason:${JSON.stringify(harmonyGap)}}
  ]}
};
function create(title, next) {
  const record=store.create(${JSON.stringify(project)}, 'status-fixture', title);
  store.change(record.id,row=>{
    const specification={status:SpecStatus.Interrogating,version:1,acceptedRevision:row.revision,draft:next};
    row.specification={...specification,coverageRevision:coverageToken(specification)};
  });
  return record.id;
}
const readyDraft={...draft,
  decisions:[
    {...draft.decisions[0],disposition:'resolved',basis:'decided',evidence:'The operator chose a native check after revising R1.',uncertainty:'None'},
    {id:'D2',decision:'Integrate the reviewed beads locally.',disposition:'resolved',basis:'decided',evidence:'The operator requested local integration for the plan.',uncertainty:'None'}
  ],
  deliveryPolicy:{decisionId:'D2',pullRequests:'none'},
  coverage:{domains:[], assessments:Object.entries({
    'problem-first':'The operator needs to see unresolved properties during discovery.',
    interpretation:'The sidebar and inspector present the same stored assessments.',
    clarity:'Open and partial marks distinguish missing evidence from incomplete evidence.',
    scope:'R1 covers the lead sidebar, retained assessments and review in the dock.',
    context:'The lead remains usable while the sidebar shows progress.',
    parsimony:'The sidebar renders the same dependency graph as the plan inspector.',
    success:'Both surfaces identify the unresolved property after a revision.',
    verification:'D1 specifies a native check that revising R1 updates the affected assessments.',
    constraints:'Planning preserves the unsent prompt and performs no Beads operations.',
    stakeholders:'The operator reviews the assessment and approves handoff.',
    risk:'The review checks which stored assessments are affected by a changed requirement.',
    'execution-readiness':'Each bead has a requirement, acceptance criterion and dependency list.',
    harmony:'The same assessment supplies both surfaces and the two graphs show the same dependencies.'
  }).map(([propertyId,reason])=>({propertyId,status:'satisfied',reason}))}
};
const gaps=[...draft.coverage.assessments,
  {propertyId:'scope',status:'open',reason:${JSON.stringify(scopeGap)}},
  {propertyId:'risk',status:'partial',reason:${JSON.stringify(riskGap)}}
];
const inProgress={...draft,coverage:{...draft.coverage,assessments:readyDraft.coverage.assessments.map(
  assessment=>gaps.find(gap=>gap.propertyId===assessment.propertyId)??assessment
)}};
const covered=create('Status inspection',inProgress);
const breakdown=draftSchema.parse({summary:'Keep the lead available during handoff.',tasks:[
  {key:'assess',title:'Record property evidence',description:'Persist the rationale for each assessed property.',acceptance:'Old assessments remain inspectable after a revision.',requirements:['R1'],owns:['socrates/assessment.ts']},
  {key:'dock',title:'Keep the lead available',description:'Keep coverage and linked work visible beside the conversation.',acceptance:'Toggling the sidebar preserves the complete unsent prompt.',requirements:['R1'],blockedBy:['assess'],owns:['socrates/presentation.ts']}
]});
const question=create('Question in progress',{...inProgress,blockingQuestions:['Which verification boundary should we use?']});
store.change(question,row=>{row.specification.exchange={prompt:{decisionId:'D1',question:'Which verification boundary should we use?',options:[{label:'Focused native check',description:'Exercise the status UI'},{label:'Keep investigating',description:'Leave the boundary open'}]}};});
const {coverage,...legacyDraft}=draft;
const legacy=create('Legacy discovery',legacyDraft);
const planOnly=store.create(${JSON.stringify(project)},'status-fixture','Standalone work breakdown');
const graphDraft = draftSchema.parse({...breakdown,tasks:[...breakdown.tasks,
  {key:'history',title:'Keep assessment history',description:'Retain previous evidence.',acceptance:'Old versions remain readable.',requirements:['R1'],blockedBy:['assess']},
  {key:'review',title:'Review changes in the dock',description:'Compare the current and previous assessment.',acceptance:'Both versions can be reviewed in the dock.',requirements:['R1'],blockedBy:['dock','history']}
]});
store.change(covered,row=>{row.leadPlan.draft=graphDraft;row.planSpecificationRevision=specificationToken(row.specification);});
store.change(planOnly.id,row=>{row.leadPlan.draft=graphDraft;});
const approved=create('Specification and linked work', readyDraft);
const activeBreakdown=draftSchema.parse({...breakdown,tasks:[...breakdown.tasks,{key:'verify',title:'Verify the handoff',description:'Confirm the evidence at the live boundary.',acceptance:'The selected bead matches the reviewed work.',requirements:['R1'],blockedBy:['dock']}]});
const linked=store.change(approved,row=>{
  row.specification.status=SpecStatus.Frozen; row.specification.approvalAt='2026-11-24T00:00:00Z';
  row.leadPlan.draft=activeBreakdown; row.approved=planDigest(activeBreakdown);
  row.graph=Object.fromEntries(activeBreakdown.tasks.map(task=>[task.key,'bd-'+task.key])); row.graph.root='bd-root';
  const target=runtimeProjectSchema.parse({root:row.project,source:{url:${JSON.stringify(sourceUrl)},projectId:${JSON.stringify(beadsProject)},reviewOnly:true},base:'main',beadsWorkspace:row.project,beadsDatabase:'fixture'});
  row.handoff={operation:crypto.randomUUID(),revision:row.revision,digest:row.approved,phase:'complete',target:{...target,id:${JSON.stringify(beadsProject)}}};
});
const statuses={assess:'closed',dock:'in_progress',verify:'blocked'};
const beads=Object.fromEntries(activeBreakdown.tasks.map(task=>[linked.graph[task.key],{id:linked.graph[task.key],title:task.title,status:statuses[task.key],revision:'read-only-fixture',metadata:{'studio.graph':linked.revision,'studio.approval':linked.approved,'studio.task':task}}]));
function sessionFor(record) {
 const manager=SessionManager.create(${JSON.stringify(project)});
 manager.appendMessage({role:'user',content:${JSON.stringify(initialPrompt)},timestamp:Date.now()});
 manager.appendCustomEntry('studio:discovery',{id:record,project:${JSON.stringify(project)}});
 if (record === planOnly.id) {
   const call={type:'toolCall',id:'draft-1',name:'draft_implementation_plan',arguments:graphDraft};
   const usage={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
   manager.appendMessage({role:'assistant',content:[call],api:'openai-completions',provider:'fixture',model:'tiny',usage,stopReason:'toolUse',timestamp:Date.now()});
   manager.appendMessage({role:'toolResult',toolCallId:call.id,toolName:call.name,content:[{type:'text',text:'Draft saved.'}],isError:false,timestamp:Date.now()});
 }
 return manager.getSessionFile();
}
const csvSession = SessionManager.create(${JSON.stringify(project)});
csvSession.appendMessage({role:'user',content:${JSON.stringify(csvStart)},timestamp:Date.now()});
console.log(JSON.stringify({covered,question,legacy,approved,beads,inProgress,readyDraft,graphDraft,session:sessionFor(covered),planOnlySession:sessionFor(planOnly.id),csvSession:csvSession.getSessionFile()}));store.close();
`,
        env,
      ),
    ),
  );
}

export async function seedPublication(project: string, env: NodeJS.ProcessEnv) {
  return z.object({ id: z.string(), session: z.string() }).parse(
    JSON.parse(
      await seedSession(
        `
import { applyDeliveryPolicy, handoffDraft } from './discovery/plan.ts';
import { Discoveries } from './discovery/store.ts';
import { coverageToken, specificationToken } from './socrates/assessment.ts';
import { SpecStatus } from './socrates/spec.ts';
import { draftSchema } from './planning/plan.ts';
import { SessionManager } from '@earendil-works/pi-coding-agent';
const project = process.argv[1], store = new Discoveries(), session = SessionManager.create(project);
const discovery = store.create(project, session.getSessionId(), 'Event export and guide');
const policy = {decisionId:'D1',pullRequests:'selected',publish:['json-export','export-guide'],merge:'manual'};
const objective = 'Publish the event exporter and its guide in separate pull requests.';
const draft = {
  objective, scope: ['Event schema, JSON export and documentation.'],
  requirements: [
    {id:'R1',outcome:'Export events using a documented JSON schema',acceptance:'The CLI and guide share the reviewed event format.'},
    {id:'R2',outcome:'Show a validated example in the guide',acceptance:'The example validates against the schema.'},
  ],
  decisions: [{id:'D1',decision:'Publish the exporter and guide separately; merge after operator review.',basis:'decided',
    evidence:'The operator selected the exporter and guide as publishers.',disposition:'resolved',uncertainty:'None'}],
  blockingQuestions: [], deliveryPolicy: policy,
  coverage: {domains:[],assessments:Object.entries({
    'problem-first':'Operators need a documented export format.',interpretation:'The event schema defines each record.',
    clarity:'The guide includes a validated sample.',scope:'The CLI and guide ship independently.',
    context:'The current command emits plain text.',parsimony:'One schema serves both publications.',
    success:'The sample and CLI output validate.',verification:'Compare a sample export against the schema.',
    constraints:'Exploratory notes stay local.',stakeholders:'The operator reviews each publication.',
    risk:'The shared example detects schema drift.','execution-readiness':'Each bead has an owned path and acceptance criterion.',
    harmony:'Both PRs use the same event schema.',
  }).map(([propertyId,reason])=>({propertyId,status:'satisfied',reason}))},
};
const tasks = [
  ['event-schema','Define the event schema','Define the shared event fields.','The schema defines event ID, type and timestamp.','schema/events.json',[]],
  ['operator-notes','Record exploratory notes','Collect observations from the first export.','The operator can inspect the local notes.','notes/export.md',[]],
  ['json-export','Implement the JSON exporter','Write the CLI exporter.','A sample export validates against the schema.','src/export.ts',['event-schema']],
  ['guide-example','Prepare a guide example','Create a sample event.','The sample validates against the shared schema.','examples/event.json',['event-schema']],
  ['export-guide','Document the export','Document how to export and validate events.','The guide reproduces the example output.','docs/export.md',['guide-example']],
].map(([key,title,description,acceptance,path,blockedBy])=>({key,title,description,acceptance,owns:[path],blockedBy,requirements:[key==='guide-example'?'R2':'R1'],assignment:{capability:'standard',reasoning:'off'}}));
const record = store.change(discovery.id,row=>{
  const spec = {status:SpecStatus.Interrogating,version:1,acceptedRevision:row.revision,draft};
  row.specification = {...spec,coverageRevision:coverageToken(spec)};
  row.leadPlan.draft = applyDeliveryPolicy(draftSchema.parse({summary:'Ship the CLI and guide independently. Keep exploratory notes local.',tasks}),policy);
  row.planSpecificationRevision = specificationToken(spec);
});
handoffDraft(record, true);
const usage = {input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
const turn = (role,content) => session.appendMessage(role === 'user' ? {role,content,timestamp:Date.now()} :
  {role,content:[{type:'text',text:content}],api:'openai-completions',provider:'fixture',model:'tiny',usage,stopReason:'stop',timestamp:Date.now()});
turn('user','Please prepare an event exporter and a guide. Both need to agree on the event format.');
turn('assistant','The CLI and guide can share one schema. Should they ship together, or do you want separate pull requests?');
turn('user',objective+' Keep the exploratory notes local. I want to review each PR before merge.');
session.appendMessage({role:'assistant',content:[{type:'toolCall',id:'plan-export',name:'draft_implementation_plan',arguments:record.leadPlan.draft}],
  api:'openai-completions',provider:'fixture',model:'tiny',usage,stopReason:'toolUse',timestamp:Date.now()});
session.appendMessage({role:'toolResult',toolCallId:'plan-export',toolName:'draft_implementation_plan',content:[{type:'text',text:'Draft saved.'}],isError:false,timestamp:Date.now()});
turn('assistant','The exporter and the guide each have their own PR. The guide includes a validated sample. The exploratory notes stay in this checkout.');
turn('user','I want to review the specification, graph and both PRs together before creating tasks.');
turn('assistant','The specification and the five beads are ready for handoff review.');
session.appendCustomEntry('studio:discovery',{id:record.id,project:record.project});
// Restore the lead model with the saved conversation; the profile comes from global configuration.
session.appendModelChange('openai-codex','local-review');
console.log(JSON.stringify({id:record.id,session:session.getSessionFile()}));store.close();
`,
        env,
        [project],
      ),
    ),
  );
}
