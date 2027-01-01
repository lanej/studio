import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const reply = z.union([z.object({ png: z.string() }), z.object({ error: z.string() })]);

export async function previewSvg(svg: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const worker = new Worker(fileURLToPath(new URL("./svg-worker.ts", import.meta.url)), {
    workerData: svg,
    env: {},
  });
  const timeout = AbortSignal.timeout(5000);
  const stop = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  try {
    const message = await new Promise<unknown>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => {
        reject(new Error("SVG preview stopped before completing."));
      });
      stop.addEventListener(
        "abort",
        () => {
          reject(new Error("SVG preview timed out or was cancelled. Try a simpler SVG."));
        },
        { once: true },
      );
      stop.throwIfAborted();
    });
    const result = reply.parse(message);
    if ("error" in result) {
      throw new Error(result.error);
    }

    return result.png;
  } finally {
    await worker.terminate();
  }
}
