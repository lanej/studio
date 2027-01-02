import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { githubCredential } from "../github/sdk.js";
import { nativeGit } from "./repository.js";

type Transfer =
  | { kind: "fetch"; refs: [string, string?] }
  | { kind: "push"; ref: string; expected?: string }
  | { kind: "remoteHead"; ref: string };

export async function gitTransfer(
  root: string,
  url: string,
  transfer: Transfer,
  signal: AbortSignal,
  beforeSend?: () => void,
): Promise<string> {
  signal.throwIfAborted();
  let token = "";
  if (url.startsWith("https://github.com/")) {
    try {
      token = await githubCredential();
    } catch (error) {
      if (transfer.kind === "push") {
        throw error;
      }
    }
  }

  const first = transfer.kind === "fetch" ? transfer.refs[0] : transfer.ref;
  const second = transfer.kind === "fetch" ? (transfer.refs[1] ?? "") : "";
  const expected = transfer.kind === "push" ? (transfer.expected ?? "") : "";
  const destination = url.startsWith("file:")
    ? fileURLToPath(url)
    : url.includes(":")
      ? url
      : resolve(root, url);
  const flag = Buffer.from(new SharedArrayBuffer(1));
  const cancel = () => {
    Atomics.store(flag, 0, 1);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    beforeSend?.();

    return await nativeGit().network(
      transfer.kind,
      root,
      destination,
      first,
      second,
      expected,
      token,
      flag,
    );
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
