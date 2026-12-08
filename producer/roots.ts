import { fileURLToPath } from "node:url";

export { packageRoot as studioRoot } from "@lanej/studio/package-resources.ts";
export const packageRoot = fileURLToPath(new URL(".", import.meta.url));
