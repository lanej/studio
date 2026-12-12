import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";

export function lockSocket(socket: string): () => void {
  const lib = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  try {
    const descriptor = openSync(`${socket}.lock`, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0) {
      closeSync(descriptor);
      throw new Error("Producer socket lock must be a private, owned file");
    }
    if (lib.symbols.flock(descriptor, 2 | 4) !== 0) {
      closeSync(descriptor);
      throw new Error("A Producer service already owns this socket.");
    }
    return () => {
      closeSync(descriptor);
    };
  } finally {
    lib.close();
  }
}

export async function clearStaleSocket(path: string, owner: number) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return;
  if (!stat.isSocket() || stat.uid !== owner)
    throw new Error("Refusing to replace an unexpected file at the Producer socket.");
  await new Promise<void>((resolve, reject) => {
    const connection = createConnection(path);
    connection.on("error", (error) => {
      if ("code" in error && error.code === "ECONNREFUSED") resolve();
      else reject(error);
    });
    connection.setTimeout(1000, () => {
      connection.destroy(new Error("Unable to confirm the Producer socket is stale."));
    });
    connection.once("connect", () => {
      connection.destroy(new Error("A service is already listening on the Producer socket."));
    });
  });
  unlinkSync(path);
}

function trustedDirectory(directory: string, owner: number): Stats {
  const parent = dirname(directory);
  if (parent !== directory) trustedDirectory(parent, owner);
  const stat = lstatSync(directory);
  if (
    !stat.isDirectory() ||
    (stat.uid !== 0 && stat.uid !== owner) ||
    ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)
  )
    throw new Error("Producer Unix socket directory has an untrusted ancestor");
  return stat;
}

export function prepareDirectory(path: string, owner: number): string {
  let directory: string;
  try {
    directory = realpathSync(path);
  } catch (error) {
    const parent = dirname(path);
    if (parent === path || !(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    directory = join(prepareDirectory(parent, owner), basename(path));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  trustedDirectory(directory, owner);
  return directory;
}
