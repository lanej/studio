import { Type } from "typebox";
import { Assert } from "typebox/value";
import { AgentRole } from "../../config.ts";
import { delegateTool, resumeTool } from "../../delegation/contracts.ts";
import { toolDialect } from "../extension.ts";

const strict = { additionalProperties: false };
const specialist = Type.String({
  description:
    "Prefer a unique name describing the job, such as retry_analyst. Honor names requested by the operator.",
  pattern: "^[A-Za-z][A-Za-z0-9_-]{0,31}$",
});
const assignment = Type.String({
  minLength: 1,
  maxLength: 8000,
  description:
    "Give a self-contained assignment. For review, include acceptance criteria, project guidance, intended base and verification evidence. Omit the author's implementation explanation for an independent reading.",
});
const wait = Type.Optional(
  Type.Boolean({ description: "Wait for the report instead of returning a background receipt." }),
);
const purpose = Type.Optional(
  Type.Literal("research", {
    description: "Morris only. Requires an Explorer and waits for the report.",
  }),
);
const profile = Type.Union([Type.Literal(AgentRole.Explorer), Type.Literal(AgentRole.Reviewer)]);
const target = Type.String({
  minLength: 1,
  description: "Specialist name or ID in this conversation.",
});
const message = Type.String({ minLength: 1, maxLength: 8000 });
const spawn = {
  name: delegateTool,
  parameters: Type.Object(
    { name: Type.Optional(specialist), role: profile, brief: assignment, wait, purpose },
    strict,
  ),
};
const codexSpawn = {
  name: delegateTool,
  parameters: Type.Object(
    {
      task_name: Type.String({
        pattern: "^[a-z][a-z0-9_]{0,31}$",
        description: "Short descriptive task name, e.g. retry_analyst.",
      }),
      message: assignment,
      agent_type: Type.Optional(Type.Union([Type.Literal("default"), profile])),
      wait,
      purpose,
    },
    strict,
  ),
};
const claudeSpawn = {
  name: "Agent",
  parameters: Type.Object(
    {
      description: Type.String({ minLength: 1, description: "Short summary of the task." }),
      prompt: assignment,
      name: Type.Optional(specialist),
      subagent_type: Type.Optional(
        Type.Union([Type.Literal("Explore"), Type.Literal("general-purpose"), profile]),
      ),
      run_in_background: Type.Optional(
        Type.Boolean({ description: "Run asynchronously in an interactive session." }),
      ),
      wait,
      purpose,
    },
    strict,
  ),
};
const resume = {
  action: "resume" as const,
  name: resumeTool,
  parameters: Type.Object({ name: target, message, wait }, strict),
};
const followup = {
  action: "followup" as const,
  name: "followup_task",
  parameters: Type.Object({ target, message, wait }, strict),
};
const send = {
  action: "steer" as const,
  name: "send_message",
  parameters: Type.Object({ target, message }, strict),
};
const claudeMessage = {
  action: "followup" as const,
  name: "SendMessage",
  parameters: Type.Object(
    { to: target, message, summary: Type.Optional(Type.String()), wait },
    strict,
  ),
};

const list = {
  name: "list_agents",
  parameters: Type.Object({ path_prefix: Type.Optional(Type.String()) }, strict),
};
const claudeList = { name: "ListAgents", parameters: Type.Object({}, strict) };

const families = {
  codex: {
    spawn: codexSpawn,
    list,
    followup,
    send,
    research:
      'call `spawn_agent` with `{task_name:"repository_research",message:"one self-contained question",agent_type:"explorer",purpose:"research"}`',
    background: "Use wait=true only for a requested synchronous handoff.",
  },
  claude: {
    spawn: claudeSpawn,
    list: claudeList,
    followup: claudeMessage,
    send: undefined,
    research:
      'call `Agent` with `{description:"Research repository facts",prompt:"one self-contained question",subagent_type:"Explore",purpose:"research"}`',
    background: "Use run_in_background=false only for a requested synchronous handoff.",
  },
  generic: {
    spawn,
    list,
    followup: resume,
    send: undefined,
    research: undefined,
    background: "Use wait=true only for a requested synchronous handoff.",
  },
};

export function delegationTools(modelId: string | undefined) {
  return families[toolDialect(modelId) ?? "generic"];
}

type Family = ReturnType<typeof delegationTools>;

type Spawn = Family["spawn"];

type Contact = NonNullable<Family["followup"] | Family["send"]>;

export function spawnInput(tool: Spawn, input: unknown) {
  Assert(tool.parameters, input);
  if ("task_name" in input) {
    const role = input.agent_type === AgentRole.Reviewer ? AgentRole.Reviewer : AgentRole.Explorer;

    return {
      name: input.task_name,
      role,
      brief: input.message,
      wait: input.wait,
      purpose: input.purpose,
    } as const;
  }

  if ("prompt" in input) {
    const background = input.run_in_background;
    if (background !== undefined && input.wait === background) {
      throw new Error("run_in_background and wait disagree. Specify only one.");
    }

    const role =
      input.subagent_type === AgentRole.Reviewer ? AgentRole.Reviewer : AgentRole.Explorer;

    return {
      name: input.name,
      role,
      brief: input.prompt,
      wait: background === undefined ? input.wait : !background,
      purpose: input.purpose,
    } as const;
  }

  return input;
}

export function contactInput(tool: Contact, input: unknown) {
  Assert(tool.parameters, input);
  let address: string;
  if ("target" in input) {
    address = input.target.replace(/^\/root\//u, "");
  } else {
    address = "to" in input ? input.to : input.name;
  }

  if (address.trim() === "" || input.message.trim() === "") {
    throw new Error("A specialist and a message are required.");
  }

  return { name: address, message: input.message, wait: "wait" in input ? input.wait : undefined };
}

export function listPrefix(tool: Family["list"], input: unknown): string {
  Assert(tool.parameters, input);
  const path = "path_prefix" in input ? input.path_prefix : undefined;
  return typeof path === "string" ? path.trim() : "";
}
