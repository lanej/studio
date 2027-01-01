import { readFileSync } from "node:fs";
import { fromJsonString, toJson } from "@bufbuild/protobuf";
import {
  codexSubmission,
  decodeCodexSubmission,
  listCodexSessions,
  probeCodexSession,
} from "./codex.js";
import {
  SessionDescriptionSchema,
  SessionIdentitySchema,
  SubmissionReceiptSchema,
} from "./generated/conversation/v1/conversation_pb.js";

async function main() {
  const action = process.argv[2];
  if (action === "list") {
    return (await listCodexSessions()).map((session) => toJson(SessionDescriptionSchema, session));
  }

  if (action === "probe") {
    await probeCodexSession(fromJsonString(SessionIdentitySchema, readFileSync(0, "utf8")));
    return true;
  }

  if (action !== "submit" && action !== "receipt") {
    throw new Error("Unknown Codex action");
  }

  const submission = decodeCodexSubmission(readFileSync(0, "utf8"));
  const receipt = await codexSubmission(submission, action === "submit");
  return { receipt: toJson(SubmissionReceiptSchema, receipt) };
}

void main()
  .then((value) => process.stdout.write(JSON.stringify(value)))
  .catch((error: unknown) => {
    process.stderr.write(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
