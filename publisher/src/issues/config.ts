import { readPublisherPolicy, readRepositoryFile } from "../repository/file.js";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { Role, clarificationTimeout, type IssuePolicy } from "./contracts.js";

const profile = Type.Object(
  {
    harness: Type.String({ minLength: 1 }),
    model: Type.String({ minLength: 1 }),
    instructions: Type.Optional(Type.String({ maxLength: 4000 })),
    timeout_ms: Type.Optional(Type.Integer({ minimum: 1000, maximum: 86400000 })),
  },
  { additionalProperties: false },
);
export const IssueConfigSchema = Type.Object(
  {
    auto_implement: Type.Optional(Type.Boolean()),
    auto_publish: Type.Optional(Type.Boolean()),
    proceed_under_assumptions: Type.Optional(Type.Boolean()),
    auto_follow_ups: Type.Optional(Type.Boolean()),
    clarification_timeout_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 604800000 })),
    clarification_timeout_disabled: Type.Optional(Type.Boolean()),
    max_concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
    profiles: Type.Object(
      {
        investigation: profile,
        implementation: profile,
        verification: profile,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type IssueConfig = Static<typeof IssueConfigSchema>;

export function loadIssuePolicy(root: string): IssuePolicy {
  const policy = readPublisherPolicy(root);
  if (policy === undefined) {
    throw new Error("Configure issues.profiles in repository publisher.toml");
  }

  const parsed: unknown = Bun.TOML.parse(policy.source);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("schema_version" in parsed) ||
    parsed.schema_version !== 1 ||
    !("issues" in parsed) ||
    !Check(IssueConfigSchema, parsed.issues)
  ) {
    throw new Error(`Configure issues.profiles in repository ${policy.name}`);
  }

  const manifestText = readRepositoryFile(join(root, ".source-code.json"));
  const manifest: unknown = manifestText === undefined ? undefined : JSON.parse(manifestText);
  const stage =
    typeof manifest === "object" &&
    manifest !== null &&
    "stage" in manifest &&
    typeof manifest.stage === "string"
      ? manifest.stage
      : "unknown";
  const config = parsed.issues;
  const convert = (value: IssueConfig["profiles"]["investigation"]) => ({
    harness: value.harness,
    model: value.model,
    instructions: value.instructions ?? "",
    timeoutMs: value.timeout_ms ?? 1800000,
  });

  return {
    hash: createHash("sha256").update(policy.source).update(stage).digest("hex"),
    stage,
    timeoutMs:
      (config.clarification_timeout_disabled ?? false)
        ? undefined
        : (config.clarification_timeout_ms ?? clarificationTimeout(stage)),
    implement: config.auto_implement ?? false,
    publish: config.auto_publish ?? false,
    assumptions: config.proceed_under_assumptions ?? false,
    followUps: config.auto_follow_ups ?? false,
    concurrency: config.max_concurrency ?? 1,
    profiles: {
      [Role.Investigation]: convert(config.profiles.investigation),
      [Role.Implementation]: convert(config.profiles.implementation),
      [Role.Verification]: convert(config.profiles.verification),
    },
  };
}
