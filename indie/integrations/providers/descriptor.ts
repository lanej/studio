import { DefaultProvider } from "../../config.ts";

export interface ProviderModel {
  provider: string;
  api: string;
  id: string;
}

export interface ProviderDescriptor {
  id: string;
  protocol: string;
  capabilities: {
    hostedWebSearch: boolean;
  };
}

// Explicit model declarations supplement Pi's provider and protocol metadata.
// Unknown models are not assumed to support hosted tools.
const mantleHostedSearchModels = new Set([
  "openai.gpt-5.4",
  "openai.gpt-5.6-terra",
  "openai.gpt-5.6-luna",
  "openai.gpt-6.1-sol",
]);

export function resolveProvider(model: ProviderModel): ProviderDescriptor {
  return {
    id: model.provider,
    protocol: model.api,
    capabilities: {
      hostedWebSearch:
        model.provider === DefaultProvider.BedrockMantle &&
        model.api === "openai-responses" &&
        mantleHostedSearchModels.has(model.id),
    },
  };
}
