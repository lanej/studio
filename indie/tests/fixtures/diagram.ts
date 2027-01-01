import type { Diagram } from "../../diagram/model.ts";

export const scopedAccess: Diagram = {
  title: "How an application gets scoped access",
  systemId: "service",
  nodes: [
    { id: "service", kind: "system", label: "Status service", detail: "Owns application grants." },
    {
      id: "infra",
      kind: "system",
      label: "Provisioner",
      detail: "Configures identities and grants.",
    },
    { id: "auth", kind: "system", label: "Identity proxy", detail: "Authenticates callers." },
    { id: "app", kind: "system", label: "Client app", detail: "Calls the service." },
    {
      id: "api",
      kind: "container",
      label: "Status API and application policy",
      detail: "Checks the caller's grants.",
    },
  ],
  edges: [
    { from: "infra", to: "auth", label: "Provisions identities" },
    {
      from: "infra",
      to: "api",
      label: "Configures grants",
      technology: "Service configuration provider",
    },
    {
      from: "auth",
      to: "api",
      label: "Supplies the signed identity used to check application grants",
      technology: "Signed identity assertion",
    },
    { from: "app", to: "auth", label: "Calls the service with a short-lived workload credential" },
  ],
};
