import { DefaultProvider } from "../../config.ts";

export interface ProviderModel {
  provider: string;
  api: string;
  id: string;
  baseUrl: string;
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
const govCloudHostedSearchModels = new Set([
  "openai.gpt-5.4",
  "openai.gpt-5.6-terra",
  "openai.gpt-5.6-luna",
]);
const commercialHostedSearchModels = new Set([...govCloudHostedSearchModels, "openai.gpt-6.1-sol"]);
const commercialSearchRegions = new Set(["us-east-1", "us-east-2", "us-west-2"]);

function supportsHostedSearch(model: ProviderModel): boolean {
  const providerId: string = DefaultProvider.BedrockMantle;
  if (model.provider !== providerId || model.api !== "openai-responses") {
    return false;
  }

  const endpoint = URL.parse(model.baseUrl);
  if (
    endpoint?.protocol !== "https:" ||
    endpoint.port !== "" ||
    endpoint.username !== "" ||
    endpoint.password !== "" ||
    endpoint.search !== "" ||
    endpoint.hash !== "" ||
    !/^\/openai\/v1\/?$/u.test(endpoint.pathname)
  ) {
    return false;
  }

  const region = /^bedrock-mantle\.([a-z0-9-]+)\.api\.aws$/u.exec(endpoint.hostname)?.[1];
  if (region === "us-gov-west-1") {
    return govCloudHostedSearchModels.has(model.id);
  }

  return (
    region !== undefined &&
    commercialSearchRegions.has(region) &&
    commercialHostedSearchModels.has(model.id)
  );
}

export function resolveProvider(model: ProviderModel): ProviderDescriptor {
  return {
    id: model.provider,
    protocol: model.api,
    capabilities: {
      hostedWebSearch: supportsHostedSearch(model),
    },
  };
}
