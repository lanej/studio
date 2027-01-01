import { mkdtemp, rm } from "node:fs/promises";
import { createServer, createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = await mkdtemp(join(tmpdir(), "studio-socket-probe-"));
const path = join(directory, "test.sock");
const server = createServer((connection) => {
  connection.end("ok");
});
try {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  await new Promise<void>((resolve, reject) => {
    const client = createConnection(path);
    client.once("error", reject);
    client.once("data", (data: Buffer) => {
      if (data.toString() === "ok") resolve();
      else reject(new Error("Unexpected Unix socket probe response"));
      client.destroy();
    });
    client.once("end", () => reject(new Error("Unix socket probe ended without a response")));
  });
  console.log("Unix-domain socket verification available.");
} catch (error) {
  console.error("Unix-domain socket verification unavailable:", error instanceof Error ? error.message : String(error));
  console.error(
    "Use a socket-capable host for full verification. For partial local verification only, run bun run test:portable.",
  );
  process.exitCode = 1;
} finally {
  if (server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
  await rm(directory, { recursive: true, force: true });
}
