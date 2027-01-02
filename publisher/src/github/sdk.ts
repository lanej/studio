import { GitHubRequestCancelledError, throwIfGitHubCancelled } from "./errors.js";
import { Octokit } from "@octokit/core";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export type GitHubRequestField = string | boolean | string[] | Record<string, string | number>[];

export interface GitHubRequest {
  method: "GET" | "POST" | "PUT" | "PATCH";
  path: string;
  headers?: Record<string, string>;
  data?: Record<string, GitHubRequestField>;
}

export interface GitHubResponse {
  status: number;
  headers: Map<string, string>;
  body: string;
}

export type GitHubTransport = (
  request: GitHubRequest,
  signal?: AbortSignal,
  beforeSend?: () => void,
) => Promise<GitHubResponse>;

export interface GitHubStreamResponse extends GitHubResponse {
  stream?: ReadableStream<Uint8Array<ArrayBuffer>>;
}

export type GitHubStreamTransport = (
  path: string,
  signal?: AbortSignal,
) => Promise<GitHubStreamResponse>;

export interface GitHubTransports {
  request: GitHubTransport;
  stream: GitHubStreamTransport;
}

export async function githubCredential(): Promise<string> {
  try {
    const { stdout } = await exec("gh", ["auth", "token", "--hostname", "github.com"], {
      timeout: 10000,
      maxBuffer: 16384,
    });
    const token = stdout.trim();
    if (token === "" || /\s/u.test(token)) {
      throw new Error("Invalid credential");
    }

    return token;
  } catch {
    throw new Error(
      "GitHub authentication unavailable; run gh auth login -h github.com and restart Publisher",
    );
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function metadata(value: unknown): { status: number; headers: Map<string, string>; data: unknown } {
  if (!record(value) || typeof value["status"] !== "number" || !record(value["headers"])) {
    throw new Error("Invalid GitHub SDK response");
  }

  const headers = new Map<string, string>();
  for (const [key, field] of Object.entries(value["headers"])) {
    if (typeof field === "string") {
      headers.set(key.toLowerCase(), field);
    }
  }
  return { status: value["status"], headers, data: value["data"] };
}

function response(value: unknown): GitHubResponse {
  const { status, headers, data } = metadata(value);
  const body =
    data instanceof ArrayBuffer
      ? Buffer.from(data).toString("utf8")
      : typeof data === "string"
        ? data
        : JSON.stringify(data ?? null);
  if (Buffer.byteLength(body) > 2 * 1024 * 1024) {
    throw new Error("GitHub response exceeds 2 MiB");
  }

  return { status, headers, body };
}

async function boundedResponse(result: Response): Promise<Response> {
  if (result.body === null) {
    return result;
  }

  const reader = result.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }

      bytes += chunk.value.byteLength;
      if (bytes > 2 * 1024 * 1024) {
        await reader.cancel();
        throw new Error("GitHub response exceeds 2 MiB");
      }

      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  return new Response(Buffer.concat(chunks), {
    status: result.status,
    statusText: result.statusText,
    headers: result.headers,
  });
}

function relativePath(path: string, signal?: AbortSignal): string {
  throwIfGitHubCancelled(signal);
  if (/^\w+:|^\/\/|[\\\r\n#]/u.test(path)) {
    throw new Error("GitHub request must use an API-relative path");
  }

  return "/" + path.replace(/^\//u, "");
}

function failedResponse(error: unknown, signal?: AbortSignal): GitHubResponse {
  if (record(error) && record(error["response"])) {
    return response(error["response"]);
  }

  if (signal?.aborted === true) {
    throw new GitHubRequestCancelledError();
  }

  throw new Error("GitHub unavailable; check authentication, access and connectivity");
}

export function sdkTransports(
  auth: () => Promise<string> = githubCredential,
  fetcher: (input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response> = fetch,
): GitHubTransports {
  let client: Promise<Octokit> | undefined;

  async function authenticated(signal?: AbortSignal): Promise<Octokit> {
    throwIfGitHubCancelled(signal);
    client ??= auth().then(
      (token) =>
        new Octokit({
          auth: token,
          userAgent: "publisher",
          request: {
            fetch: async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
              boundedResponse(await fetcher(input, init)),
          },
        }),
    );
    const octokit = await client;
    throwIfGitHubCancelled(signal);
    return octokit;
  }

  return {
    async request(request, signal, beforeSend) {
      const url = relativePath(request.path, signal);
      const octokit = await authenticated(signal);
      beforeSend?.();
      try {
        return response(
          await octokit.request({
            method: request.method,
            url,
            ...(!request.headers ? {} : { headers: request.headers }),
            ...(!request.data ? {} : { data: request.data }),
            request: {
              signal: !signal
                ? AbortSignal.timeout(20000)
                : AbortSignal.any([signal, AbortSignal.timeout(20000)]),
            },
          }),
        );
      } catch (error) {
        return failedResponse(error, signal);
      }
    },
    async stream(path, signal) {
      const url = relativePath(path, signal);
      const octokit = await authenticated(signal);
      const connecting = new AbortController();
      const timeout = setTimeout(() => {
        connecting.abort();
      }, 20000);
      const lifetime = signal ? AbortSignal.any([signal, connecting.signal]) : connecting.signal;
      let stream: ReadableStream<Uint8Array<ArrayBuffer>> | undefined;
      try {
        const result = await octokit.request({
          method: "GET",
          url,
          headers: { accept: "text/event-stream" },
          request: {
            signal: lifetime,
            parseSuccessResponseBody: false,
            fetch: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
              const opened = await fetcher(input, { ...init, redirect: "error" });
              if (
                opened.ok &&
                opened.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ===
                  "text/event-stream" &&
                opened.body !== null
              ) {
                // The deadline bounds connection setup, while cancellation owns the stream lifetime.
                clearTimeout(timeout);
                stream = opened.body;
                return opened;
              }

              return boundedResponse(opened);
            },
          },
        });
        throwIfGitHubCancelled(signal);
        if (stream === undefined) {
          throw new Error("Invalid GitHub event stream response");
        }

        const { status, headers } = metadata(result);
        return { status, headers, body: "", stream };
      } catch (error) {
        return failedResponse(error, signal);
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

export function sdkTransport(
  auth: () => Promise<string> = githubCredential,
  fetcher: (input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response> = fetch,
): GitHubTransport {
  return sdkTransports(auth, fetcher).request;
}
