import { fileURLToPath } from "node:url";

export { packageRoot as studioRoot } from "@lanej/indie/package-resources.ts";
export const packageRoot = fileURLToPath(new URL(".", import.meta.url));
