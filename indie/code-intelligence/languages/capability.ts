export type CapabilityStatus<Backend extends string> =
  | { readonly state: "not-declared" }
  | { readonly state: "ready"; readonly backend: Backend; readonly asset: string }
  | {
      readonly state: "asset-unavailable" | "failed-to-load";
      readonly backend: Backend;
      readonly asset: string;
      readonly reason: string;
    };

export type DeclaredCapability<Backend extends string> = Exclude<
  CapabilityStatus<Backend>,
  { state: "not-declared" }
>;

export function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
