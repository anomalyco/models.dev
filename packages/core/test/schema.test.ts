import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { AuthoredModel, AuthoredModelV2, Provider } from "../src/index.js";
import { modelV2ToV1 } from "../src/translate.js";
import { patchModelV2 } from "../src/model-file-v2.js";

type AuthoredModelData = z.infer<typeof AuthoredModel>;

const dateFields = ["knowledge", "release_date", "last_updated"] as const;

describe("model schema", () => {
  test("rejects unknown nested model configuration fields", () => {
    const result = AuthoredModel.safeParse({
      ...baseModel({}),
      cost: {
        input: 1,
        output: 2,
        cache_reed: 0.1,
      },
      provider: {
        npm: "example-sdk",
        typo: true,
      },
      experimental: {
        typo: true,
        modes: {
          fast: {
            typo: true,
            provider: {
              typo: true,
            },
          },
        },
      },
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.map((issue) => issue.path.join("."))).toEqual(
      expect.arrayContaining([
        "cost",
        "provider",
        "experimental",
        "experimental.modes.fast",
        "experimental.modes.fast.provider",
      ]),
    );
  });

  test("requires reasoning_options when reasoning is true", () => {
    const model = baseModel({ reasoning: true });

    expect(AuthoredModel.safeParse(model).success).toBe(false);
  });

  test("accepts empty reasoning_options when reasoning is true", () => {
    const model = baseModel({
      reasoning: true,
      reasoning_options: [],
    });

    expect(AuthoredModel.safeParse(model).success).toBe(true);
  });

  test("rejects reasoning_options when reasoning is false", () => {
    const model = baseModel({
      reasoning: false,
      reasoning_options: [],
    });

    expect(AuthoredModel.safeParse(model).success).toBe(false);
  });

  test("accepts decision model types", () => {
    const model = baseModel({ type: "decision" });

    expect(AuthoredModel.safeParse(model).success).toBe(true);
  });

  test("accepts calendar-valid model dates", () => {
    for (const field of dateFields) {
      for (const value of [
        "2026-02",
        "2024-02-29",
        "2000-02-29",
        "2026-12-31",
      ]) {
        expect(
          AuthoredModel.safeParse({
            ...baseModel({}),
            [field]: value,
          }).success,
        ).toBe(true);
      }
    }
  });

  test("rejects impossible model dates", () => {
    for (const field of dateFields) {
      for (const value of [
        "2026-00",
        "2026-13",
        "2025-02-29",
        "1900-02-29",
        "2026-02-30",
        "2026-04-31",
      ]) {
        expect(
          AuthoredModel.safeParse({
            ...baseModel({}),
            [field]: value,
          }).success,
        ).toBe(false);
      }
    }
  });
});

describe("provider schema", () => {
  const mergeGatewayProvider = {
    id: "merge-gateway",
    name: "Merge Gateway",
    env: ["MERGE_GATEWAY_API_KEY"],
    npm: "merge-gateway-ai-sdk-provider",
    api: "https://api-gateway.merge.dev/v1/ai-sdk",
    doc: "https://docs.merge.dev/merge-gateway",
    models: {},
  };

  test("accepts Merge Gateway's native package with its OpenAI-compatible API", () => {
    expect(Provider.safeParse(mergeGatewayProvider).success).toBe(true);
  });

  test("requires the compatibility API for the Merge Gateway package", () => {
    const { api: _api, ...providerWithoutApi } = mergeGatewayProvider;

    expect(Provider.safeParse(providerWithoutApi).success).toBe(false);
  });
});

describe("v2 API tables", () => {
  const issues = (api: Record<string, unknown>) => {
    const result = AuthoredModelV2.safeParse({ id: "m", base_model: "lab/m", api });
    return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  };

  test("media_input is only allowed on systemone tables", () => {
    expect(issues({ systemone: { compatibility: { media_input: "state" } } })).toEqual([]);
    expect(issues({ systemone: { compatibility: { media_input: "root" } } })).toEqual([]);
    expect(issues({ "chat-completions": { compatibility: { media_input: "state" } } })).toEqual([
      "api.chat-completions.compatibility.media_input: compatibility.media_input is only allowed on [api.systemone], not [api.chat-completions]",
    ]);
  });

  test("max_tokens_field is only allowed on chat-completions tables", () => {
    expect(issues({ "chat-completions": { compatibility: { max_tokens_field: "max_tokens" } } })).toEqual([]);
    expect(issues({ messages: { compatibility: { max_tokens_field: "max_tokens" } } })).toEqual([
      "api.messages.compatibility.max_tokens_field: compatibility.max_tokens_field is only allowed on [api.chat-completions], not [api.messages]",
    ]);
  });

  test("recommended_api must name one of the model's tables", () => {
    const recommended = (api: Record<string, unknown> | undefined, recommended_api: string) => {
      const result = AuthoredModelV2.safeParse({ id: "m", base_model: "lab/m", api, recommended_api });
      return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    };
    expect(recommended({ "generate-content": {}, interactions: {} }, "interactions")).toEqual([]);
    expect(recommended({ "generate-content": {}, "chat-completions": {} }, "interactions")).toEqual([
      'recommended_api: recommended_api = "interactions" must name one of the model\'s [api.*] tables: generate-content, chat-completions',
    ]);
    expect(recommended(undefined, "interactions")).toEqual([
      'recommended_api: recommended_api = "interactions" needs an [api.interactions] table, but the model has no [api.*] tables',
    ]);
    expect(recommended({ responses: {} }, "not-a-protocol")).not.toEqual([]);
  });

  test("reasoning_field is only allowed on chat-completions tables", () => {
    expect(issues({ "chat-completions": { compatibility: { reasoning_field: "reasoning_content" } } })).toEqual([]);
    expect(issues({ responses: { compatibility: { reasoning_field: "reasoning_content" } } })).toEqual([
      "api.responses.compatibility.reasoning_field: compatibility.reasoning_field is only allowed on [api.chat-completions], not [api.responses]",
    ]);
  });
});

function baseModel(overrides: Partial<AuthoredModelData>) {
  return {
    id: "example/model",
    name: "Example Model",
    description: "Example model for schema validation and regression tests",
    attachment: false,
    reasoning: false,
    tool_call: true,
    release_date: "2026-01-01",
    last_updated: "2026-01-01",
    modalities: {
      input: ["text"],
      output: ["text"],
    },
    open_weights: false,
    limit: {
      context: 1_000,
      output: 100,
    },
    cost: {
      input: 1,
      output: 2,
    },
    ...overrides,
  };
}

describe("v2 batch pricing", () => {
  const issues = (model: Record<string, unknown>) => {
    const result = AuthoredModelV2.safeParse({ id: "m", base_model: "lab/m", ...model });
    return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  };
  const batchPrice = { multipliers: [{ when: { batch: { equals: true } }, factor: { text: 0.5 } }] };

  test("a batch price is accepted on a model whose host batches it", () => {
    expect(issues({ capabilities: { batch: true }, cost: batchPrice })).toEqual([]);
  });

  test("a batch price needs capabilities.batch, at any depth of the condition", () => {
    expect(issues({ cost: batchPrice })).toEqual([
      "capabilities.batch: A batch price (a multiplier or override on `batch`) needs capabilities.batch = true",
    ]);
    expect(
      issues({
        cost: {
          multipliers: [{ when: { all: [{ region: { equals: "us" } }, { batch: { equals: true } }] }, factor: 0.5 }],
        },
      }),
    ).toEqual(["capabilities.batch: A batch price (a multiplier or override on `batch`) needs capabilities.batch = true"]);
  });

  test("a batch price override needs capabilities.batch too", () => {
    const override = { text: { input: { price: 1, cache: { read: 0.1 }, overrides: [{ when: { batch: { equals: true } }, cache: { read: 1 } }] } } };
    expect(issues({ cost: override })).toEqual([
      "capabilities.batch: A batch price (a multiplier or override on `batch`) needs capabilities.batch = true",
    ]);
    expect(issues({ capabilities: { batch: true }, cost: override })).toEqual([]);
  });

  test("the batch condition only takes a boolean", () => {
    expect(issues({ capabilities: { batch: true }, cost: { multipliers: [{ when: { batch: { equals: "yes" } }, factor: 0.5 }] } })).not.toEqual([]);
  });
});

describe("v2 partial modalities", () => {
  const issues = (model: Record<string, unknown>) => {
    const result = AuthoredModelV2.safeParse({ id: "m", ...model });
    return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  };

  test("a base_model file lists only the modality side that differs", () => {
    expect(issues({ base_model: "lab/m", modalities: { input: ["text", "image/png"] } })).toEqual([]);
    expect(modelV2ToV1({ id: "m", base_model: "lab/m", modalities: { input: ["text", "image/png"] } }).modalities)
      .toEqual({ input: ["text", "image"] });
  });

  test("a synced change keeps the side the file leaves to the lab out", () => {
    const doc = { schema: 2, base_model: "lab/m", modalities: { input: ["text", "image/png"] } };
    const before = { base_model: "lab/m", modalities: { input: ["text", "image"] } };
    const after = { base_model: "lab/m", modalities: { input: ["text"] } };
    expect(patchModelV2(doc, before, after).modalities).toEqual({ input: ["text"] });
  });

  test("a file without base_model lists both sides", () => {
    expect(issues({ modalities: { input: ["text"] } })).toEqual([
      "modalities.output: Required: only a base_model file may leave a modality side to the lab",
    ]);
  });
});
