import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, realpath, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import { clone, create, equals, toJsonString } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { createValidateInterceptor } from "@connectrpc/validate";
import {
  ConversationService,
  ConversationSubmissionSchema,
  SessionIdentitySchema,
  SubmissionReceiptSchema,
  SubmissionState,
  type ConversationSubmission,
  type SessionDescription,
  type SessionIdentity,
  type SubmissionReceipt,
} from "./generated/conversation/v1/conversation_pb.js";

export const conversationRequestLimit = 1024 * 1024;

export function conversationDirectory(): string {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new Error("Conversation attachment requires Unix process ownership");
  }

  return join(tmpdir(), `copydesk-${String(uid)}`);
}

async function privateDirectory(): Promise<string> {
  const path = conversationDirectory();
  await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
  });
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0
  ) {
    throw new Error("Conversation socket directory is not privately owned");
  }

  return realpath(path);
}

export function assertTarget(actual: SessionIdentity | undefined, expected: SessionIdentity): void {
  if (!actual || !equals(SessionIdentitySchema, actual, expected)) {
    throw new ConnectError("The selected conversation activation changed", Code.FailedPrecondition);
  }
}

export function validateSubmission(submission: ConversationSubmission): void {
  if (
    Buffer.byteLength(toJsonString(ConversationSubmissionSchema, submission)) >
    conversationRequestLimit
  ) {
    throw new ConnectError("Submission exceeds the byte limit", Code.ResourceExhausted);
  }

  if (
    !submission.target ||
    submission.requestId === "" ||
    submission.requestId.length > 200 ||
    submission.messages.length < 1 ||
    submission.messages.length > 32
  ) {
    throw new ConnectError("Invalid submission envelope", Code.InvalidArgument);
  }

  for (const message of submission.messages) {
    if (
      message.text.trim() === "" ||
      message.text.length > 20000 ||
      message.references.length > 32
    ) {
      throw new ConnectError("Message must have text", Code.InvalidArgument);
    }

    for (const reference of message.references) {
      const { path, range, capturedText, digest } = reference;
      if (
        path === "" ||
        path.length > 4096 ||
        capturedText.length > 100000 ||
        isAbsolute(path) ||
        path === "." ||
        path === ".." ||
        path.startsWith("../") ||
        normalize(path) !== path
      ) {
        throw new ConnectError(
          "Reference must be a normalized worktree-relative path",
          Code.InvalidArgument,
        );
      }

      if (
        range &&
        (range.startLine < 1 ||
          range.endLine < range.startLine ||
          range.endLine - range.startLine + 1 !== capturedText.split("\n").length)
      ) {
        throw new ConnectError(
          "Reference range does not match captured lines",
          Code.InvalidArgument,
        );
      }

      if (createHash("sha256").update(capturedText).digest("hex") !== digest) {
        throw new ConnectError(
          "Reference digest does not match its captured text",
          Code.InvalidArgument,
        );
      }
    }
  }
}

/** Every comment and its immutable references stay together in one native user input. */
export function renderSubmission(submission: ConversationSubmission): string {
  return `Copydesk submission ${submission.requestId}\n${JSON.stringify(
    submission.messages.map(({ text, references }) => ({
      message: text,
      references: references.map(({ path, range, capturedText, digest, dirty }) => ({
        path,
        ...(range ? { startLine: range.startLine, endLine: range.endLine } : {}),
        capturedText,
        digest,
        dirty,
      })),
    })),
    null,
    2,
  )}`;
}

export interface ConversationProvider {
  describe(): SessionDescription;
  submit(submission: ConversationSubmission): SubmissionReceipt;
  receipt(requestId: string): SubmissionReceipt;
}

/** Filesystem permissions authenticate the local Unix user. No credential is published in discovery metadata. */
export async function serveConversation(
  provider: ConversationProvider,
): Promise<{ socketPath: string; editorAttached(): boolean; close(): Promise<void> }> {
  const directory = await privateDirectory();
  const socketPath = join(directory, `s-${randomBytes(8).toString("hex")}.sock`);
  const identity = provider.describe().identity;
  if (!identity) {
    throw new Error("Conversation identity is required");
  }

  const target = clone(SessionIdentitySchema, identity);
  let attachedUntil = 0;
  const server = createServer(
    connectNodeAdapter({
      readMaxBytes: conversationRequestLimit,
      interceptors: [createValidateInterceptor()],
      routes(router) {
        router.service(ConversationService, {
          getSession: (_request, context) => {
            const session = provider.describe();
            if (
              session.available &&
              session.identity &&
              equals(SessionIdentitySchema, session.identity, target) &&
              context.requestHeader.get("Copydesk-Attach") === target.generation
            ) {
              attachedUntil = performance.now() + 15_000;
            }

            return { session };
          },
          submitMessages: ({ submission }) => {
            if (!submission) {
              throw new ConnectError("Missing submission", Code.InvalidArgument);
            }

            assertTarget(submission.target, target);
            validateSubmission(submission);
            return { receipt: provider.submit(submission) };
          },
          getSubmission: ({ target: requested, requestId }) => {
            assertTarget(requested, target);
            return { receipt: provider.receipt(requestId) };
          },
        });
      },
    }),
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  await chmod(socketPath, 0o600);

  return {
    socketPath,
    editorAttached: () => performance.now() < attachedUntil,
    async close() {
      attachedUntil = 0;
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
      // Node removes its own Unix socket on close. Never unlink another endpoint.
      await unlink(socketPath).catch(() => {});
    },
  };
}

export function receiptFor(
  submission: ConversationSubmission,
  state: SubmissionState,
  reason = "",
): SubmissionReceipt {
  return create(SubmissionReceiptSchema, {
    requestId: submission.requestId,
    target: submission.target,
    state,
    reason,
  });
}
