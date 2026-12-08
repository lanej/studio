import { dlopen, FFIType } from "bun:ffi";
import { closeSync, constants, existsSync, mkdirSync, openSync, readlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const studio = readlinkSync(fileURLToPath(new URL("../node_modules/@lanej/studio", import.meta.url)));
const parent = dirname(studio);
const legacyStudio = dirname(parent);
const shared = dirname(legacyStudio);
const lockName = ".studio-package-use.lock";
const legacyPackage =
  basename(parent) === "releases" && basename(legacyStudio) === "studio" && basename(shared) === "share";
// The installer creates the lock before moving the manifest out of place.
const installedPackage =
  basename(studio) === "studio" &&
  (basename(parent) === "lib" || existsSync(join(studio, "installation.json")) || existsSync(join(parent, lockName)));
const lib = legacyPackage ? join(dirname(shared), "lib") : installedPackage ? parent : undefined;

if (lib !== undefined) {
  mkdirSync(lib, { recursive: true });
  const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  try {
    const fd = openSync(join(lib, lockName), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    const sharedNonblocking = 1 | 4;
    if (libc.symbols.flock(fd, sharedNonblocking) !== 0) {
      closeSync(fd);
      throw new Error("Studio is replacing its installed package. Retry Producer after the upgrade finishes.");
    }
    // The descriptor holds the package in place for this process's lifetime.
  } finally {
    libc.close();
  }
}
