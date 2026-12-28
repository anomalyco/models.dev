import { expect, test } from "bun:test";

import {
  buildLLMGatewayMappedModel,
  buildLLMGatewayModel,
  type LLMGatewayModel,
} from "../src/sync/providers/llmgateway.js";

function mappedModel(overrides: Partial<LLMGatewayModel> = {}): LLMGatewayModel {
  return {
    id: "prime-intellect/deepseek-v4.1-flash-latest",
    name: "DeepSeek V4.1 Flash Latest (Prime Intellect)",
    created: 1797206400,
    family: "deepseek",
    architecture: {
      input_modalities: ["text", "image"],
      output_modalities: ["text"],
    },
    providers: [{
      providerId: "prime-intellect",
      externalId: "deepseek/deepseek-v4.1-flash-1214",
      vision: true,
      tools: true,
      reasoning: true,
      reasoning_efforts: ["none", "low", "high", "max"],
    }],
    pricing: {
      prompt: "0.12e-6",
      completion: "0.48e-6",
      input_cache_read: "0.0024e-6",
    },
    context_length: 1_048_576,
    max_output: 131_072,
    supported_parameters: ["temperature", "max_tokens", "tools", "reasoning"],
    structured_outputs: true,
    ...overrides,
  };
}

function aggregatedModel(overrides: Partial<LLMGatewayModel> = {}): LLMGatewayModel {
  return {
    id: "deepseek-v4.1-flash-latest",
    name: "DeepSeek V4.1 Flash Latest",
    created: 1797206400,
    family: "deepseek",
    architecture: {
      input_modalities: ["text", "image"],
      output_modalities: ["text"],
    },
    providers: [{
      providerId: "deepseek",
      reasoning_efforts: ["none", "low", "high", "max"],
    }],
    pricing: {
      prompt: "0.1e-6",
      completion: "0.4e-6",
      input_cache_read: "0.0025e-6",
    },
    context_length: 1_050_000,
    supported_parameters: ["temperature", "max_tokens", "tools", "reasoning"],
    structured_outputs: false,
    ...overrides,
  };
}

test("resolves mapped virtual_model_target aliases against canonical base metadata", () => {
  const model = buildLLMGatewayMappedModel(mappedModel({
    virtual_model_target: "prime-intellect/deepseek-v4.1-flash-1214",
    providers: [{
      providerId: "prime-intellect",
      vision: true,
      tools: true,
      reasoning: true,
      reasoning_efforts: ["none", "low", "high", "max"],
    }],
  }), undefined);

  expect(model).toEqual({
    base_model: "deepseek/deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash Latest (Prime Intellect)",
    reasoning_options: [{ type: "effort", values: ["none", "low", "high", "max"] }],
    structured_output: true,
    limit: {
      context: 1_048_576,
      output: 131_072,
    },
    cost: {
      input: 0.12,
      output: 0.48,
      cache_read: 0.0024,
    },
  });
});

test("resolves aggregated virtual_model_target aliases against canonical base metadata", () => {
  const model = buildLLMGatewayModel(aggregatedModel({
    virtual_model_target: "deepseek-v4.1-flash-1214",
  }), undefined);

  expect(model).toEqual({
    base_model: "deepseek/deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash Latest",
    reasoning_options: [{ type: "effort", values: ["none", "low", "high", "max"] }],
    limit: {
      context: 1_050_000,
    },
    cost: {
      input: 0.1,
      output: 0.4,
      cache_read: 0.0025,
    },
  });
});

test("falls back to single-provider externalId when virtual_model_target is absent", () => {
  const prefixed = buildLLMGatewayMappedModel(mappedModel({
    id: "prime-intellect/deepseek-flash-alias",
    name: "DeepSeek Flash Alias (Prime Intellect)",
    virtual_model_target: undefined,
    providers: [{
      providerId: "prime-intellect",
      externalId: "deepseek/deepseek-v4.1-flash-1214",
      vision: true,
      tools: true,
      reasoning: true,
      reasoning_efforts: ["none", "low", "high", "max"],
    }],
  }), undefined);
  expect(prefixed).toMatchObject({ base_model: "deepseek/deepseek-v4.1-flash-1214" });

  const bareSlug = buildLLMGatewayMappedModel(mappedModel({
    id: "prime-intellect/deepseek-flash-alias",
    name: "DeepSeek Flash Alias (Prime Intellect)",
    virtual_model_target: undefined,
    providers: [{
      providerId: "prime-intellect",
      externalId: "deepseek-v4.1-flash-1214",
      vision: true,
      tools: true,
      reasoning: true,
      reasoning_efforts: ["none", "low", "high", "max"],
    }],
  }), undefined);
  expect(bareSlug).toMatchObject({ base_model: "deepseek/deepseek-v4.1-flash-1214" });
});

test("strips serving-provider prefix and display suffix before inferring family", () => {
  // Without stripping, "prime-intellect" / "(Prime Intellect)" matches the
  // 9-char "intellect" family ahead of the 8-char "deepseek" family.
  const deepseekOnPrime = buildLLMGatewayMappedModel(mappedModel({
    id: "prime-intellect/deepseek-unreleased",
    name: "DeepSeek Unreleased (Prime Intellect)",
    virtual_model_target: undefined,
    providers: [{
      providerId: "prime-intellect",
      externalId: "deepseek/deepseek-unreleased",
      vision: false,
      tools: true,
      reasoning: false,
    }],
  }), undefined);
  expect(deepseekOnPrime).toMatchObject({ family: "deepseek" });

  // Nested parentheses in provider display names are stripped cleanly too.
  const nestedProvider = buildLLMGatewayMappedModel(mappedModel({
    id: "vertex-openai/deepseek-unreleased",
    name: "DeepSeek Unreleased (Vertex AI (OpenAI-compatible))",
    virtual_model_target: undefined,
    providers: [{
      providerId: "vertex-openai",
      externalId: "deepseek/deepseek-unreleased",
      vision: false,
      tools: true,
      reasoning: false,
    }],
  }), undefined);
  expect(nestedProvider).toMatchObject({ family: "deepseek" });

  // A genuine Prime Intellect model still infers family = "intellect".
  const intellectOnPrime = buildLLMGatewayMappedModel(mappedModel({
    id: "prime-intellect/intellect-9",
    name: "INTELLECT-9 (Prime Intellect)",
    family: "prime-intellect",
    virtual_model_target: undefined,
    providers: [{
      providerId: "prime-intellect",
      externalId: "prime-intellect/intellect-9",
      vision: false,
      tools: true,
      reasoning: true,
      reasoning_efforts: ["low", "high", "max"],
    }],
  }), undefined);
  expect(intellectOnPrime).toMatchObject({ family: "intellect" });
});

test("ignores synthetic full-context and 90%-context max_output on new mapped factored models", () => {
  // models/thinkingmachines/inkling-2-small.toml: context 1_048_576, output 262_144
  const inkling = buildLLMGatewayMappedModel(mappedModel({
    id: "prime-intellect/inkling-2-small",
    name: "Inkling 2 Small (Prime Intellect)",
    family: "thinkingmachines",
    context_length: 1_048_576,
    max_output: 1_048_576,
    providers: [{
      providerId: "prime-intellect",
      externalId: "thinkingmachines/inkling-2-small",
      vision: true,
      tools: true,
      reasoning: true,
      reasoning_efforts: ["none", "minimal", "low", "medium", "high", "max"],
    }],
  }), undefined);
  expect(inkling).toMatchObject({ base_model: "thinkingmachines/inkling-2-small" });
  expect("limit" in inkling!).toBe(false);

  // models/zhipuai/glm-5.4.toml: context 1_000_000, output 131_072
  // 943_718 = Math.floor(1_048_576 * 0.9)
  const glm = buildLLMGatewayMappedModel(mappedModel({
    id: "prime-intellect/glm-5.4",
    name: "GLM-5.4 (Prime Intellect)",
    family: "zai",
    context_length: 1_048_576,
    max_output: 943_718,
    providers: [{
      providerId: "prime-intellect",
      externalId: "z-ai/glm-5.4",
      vision: true,
      tools: true,
      reasoning: true,
      reasoning_efforts: ["low", "high", "max"],
    }],
  }), undefined);
  expect(glm).toMatchObject({
    base_model: "zhipuai/glm-5.4",
    limit: { context: 1_048_576 },
  });
  expect((glm as { limit?: { output?: number } }).limit?.output).toBeUndefined();
});

test("keeps synthetic max_output stable on existing files while staying clean on resyncs", () => {
  const inklingSource = mappedModel({
    id: "prime-intellect/inkling-2-small",
    name: "Inkling 2 Small (Prime Intellect)",
    family: "thinkingmachines",
    context_length: 1_048_576,
    max_output: 1_048_576,
    providers: [{
      providerId: "prime-intellect",
      externalId: "thinkingmachines/inkling-2-small",
      vision: true,
      tools: true,
      reasoning: true,
      reasoning_efforts: ["none", "minimal", "low", "medium", "high", "max"],
    }],
  });

  // Clean resync (existing resolved file inherits lab output 262_144): stays clean.
  const cleanResync = buildLLMGatewayMappedModel(inklingSource, {
    base_model: "thinkingmachines/inkling-2-small",
    name: "Inkling 2 Small (Prime Intellect)",
    limit: { context: 1_048_576, output: 262_144 },
  });
  expect("limit" in cleanResync!).toBe(false);

  // Existing file that already stamped 1_048_576: preserved to avoid v1 churn.
  const existingStamped = buildLLMGatewayMappedModel(inklingSource, {
    base_model: "thinkingmachines/inkling-2-small",
    name: "Inkling 2 Small (Prime Intellect)",
    limit: { context: 1_048_576, output: 1_048_576 },
  });
  expect(existingStamped).toMatchObject({ limit: { output: 1_048_576 } });
});