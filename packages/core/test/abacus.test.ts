import { expect, test } from "bun:test";

import {
  abacus,
  AbacusModel,
  AbacusResponse,
  buildAbacusModel,
  hostLimit,
  resolveAbacusBaseModel,
} from "../src/sync/providers/abacus.js";

function abacusModel(overrides: Partial<AbacusModel> = {}): AbacusModel {
  return {
    id: "gpt-5.4",
    provider: "openai",
    model_type: "text_generation",
    input_modalities: ["text", "image"],
    output_modalities: ["text"],
    input_token_rate: "0.000004",
    output_token_rate: "0.00002",
    cached_input_token_rate: "0.0000004",
    context_length: 400_000,
    max_completion_tokens: 128_000,
    tools: true,
    thinking: true,
    ...overrides,
  };
}

test("builds a factored model from feed rates, limits, and lab metadata", () => {
  const built = buildAbacusModel(abacusModel());
  expect(built).toBeDefined();
  expect(built?.model).toMatchObject({
    base_model: "openai/gpt-5.4",
    base_model_omit: ["limit.input"],
    reasoning_options: [],
    cost: { input: 4, output: 20, cache_read: 0.4 },
    limit: { context: 400_000 },
    modalities: { input: ["text", "image"] },
  });
  expect(built?.model).not.toHaveProperty("name");
  expect(built?.model).not.toHaveProperty("description");
  expect(built?.model).not.toHaveProperty("reasoning");
  expect(built?.model).not.toHaveProperty("tool_call");
  expect(built?.model).not.toHaveProperty("limit.output");
});

test("narrows input modalities to the kinds the feed accepts, keeping lab MIME types", () => {
  const built = buildAbacusModel(abacusModel({
    id: "zai-org/GLM-5.3-Flash",
    provider: "zai",
    input_modalities: ["text", "image"],
  }));
  expect(built?.v2Set).toEqual({
    "modalities.input": ["text", "image/jpeg", "image/png"],
    "modalities.output": ["text"],
  });
});

test("keeps an authored narrower MIME list that covers the accepted kinds", () => {
  const built = buildAbacusModel(
    abacusModel({ id: "grok-4.3", provider: "xai", input_modalities: ["text", "image"] }),
    undefined,
    { modalities: { input: ["text", "image/jpeg", "image/png"], output: ["text"] } },
  );
  expect(built?.v2Set?.["modalities.input"]).toEqual(["text", "image/jpeg", "image/png"]);
});

test("replaces an authored MIME list that no longer covers the accepted kinds", () => {
  const built = buildAbacusModel(
    abacusModel({ id: "grok-4.3", provider: "xai", input_modalities: ["text", "image"] }),
    undefined,
    { modalities: { input: ["text"], output: ["text"] } },
  );
  expect(built?.v2Set?.["modalities.input"]).toEqual(["text", "image/jpeg", "image/png", "image/webp"]);
});

test("retains local models absent from the feed instead of deleting them", () => {
  expect(abacus.deleteMissing).toBe(false);
  expect(abacus.missingNotice?.(["gone.toml"])).toEqual([
    "1 local Abacus models were absent from the RouteLLM feed or skipped by the sync and were retained for manual lifecycle review.",
    "Retained local paths: `gone.toml`",
  ]);
});

test("does not write a modality override when the feed accepts every lab kind", () => {
  const built = buildAbacusModel(abacusModel({
    id: "zai-org/GLM-5.3",
    provider: "zai",
    input_modalities: ["text"],
    thinking: undefined,
  }));
  expect(built?.v2Set).toBeUndefined();
});

test("a feed row with absent or empty modality lists fails the parse", () => {
  const { input_modalities: _input, output_modalities: _output, ...missing } = abacusModel();
  const rows = [
    missing,
    { ...abacusModel(), input_modalities: [] },
    { ...abacusModel(), output_modalities: [] },
  ];
  for (const row of rows) {
    expect(AbacusResponse.safeParse({ data: [row] }).success).toBe(false);
    expect(() => abacus.parseModels({ data: [row] })).toThrow();
  }
});

test("resolves lab entries from bare, vendor-prefixed, provider-qualified, and region-prefixed ids", () => {
  expect(resolveAbacusBaseModel(abacusModel({ id: "gpt-5.4", provider: "openai" }))).toBe("openai/gpt-5.4");
  expect(resolveAbacusBaseModel(abacusModel({ id: "openai/gpt-5.4", provider: "openai" }))).toBe("openai/gpt-5.4");
  expect(resolveAbacusBaseModel(abacusModel({ id: "MiniMaxAI/MiniMax-M3.1-Flash", provider: "minimax" })))
    .toBe("minimax/MiniMax-M3.1-Flash");
  expect(resolveAbacusBaseModel(abacusModel({ id: "claude-opus-5-5-fast", provider: "anthropic" })))
    .toBe("anthropic/claude-opus-5-5");
  expect(resolveAbacusBaseModel(abacusModel({ id: "us.amazon.ergo-1.0", provider: "amazon" })))
    .toBe("amazon/ergo-1.0");
});

test("an existing authored base_model always wins", () => {
  expect(resolveAbacusBaseModel(
    abacusModel({ id: "claude-opus-4-6", provider: "anthropic" }),
    "anthropic/claude-opus-4-6",
  )).toBe("anthropic/claude-opus-4-6");
});

test("an id with no lab entry is reported as missing instead of invented", () => {
  const model = abacusModel({ id: "unknown-provider/not-a-lab-model" });
  expect(resolveAbacusBaseModel(model)).toBeUndefined();
  expect(buildAbacusModel(model)).toBeUndefined();
  expect(abacus.translateModel(model, {
    existing: () => undefined,
    authored: () => undefined,
  })).toBeUndefined();
  const noExisting = { existing: () => undefined };
  expect(abacus.missingModelID?.(model, noExisting)).toBe("unknown-provider/not-a-lab-model");
});

test("non-chat lab models are skipped and keep any local file through sourceID", () => {
  for (const model of [
    abacusModel({ id: "gpt-4o-transcribe", provider: "openai", thinking: undefined }),
    abacusModel({ id: "gemini-3-pro-image", provider: "google", output_modalities: ["text", "image"] }),
  ]) {
    expect(buildAbacusModel(model)).toBeUndefined();
    expect(abacus.missingModelID?.(model, { existing: () => undefined })).toBeUndefined();
    expect(abacus.sourceID?.(model)).toBe(model.id);
  }
});

test("a local full-inline entry without lab metadata is skipped, not reported missing", () => {
  const model = abacusModel({ id: "route-llm", provider: "abacus", thinking: undefined });
  expect(buildAbacusModel(model)).toBeUndefined();
  expect(abacus.missingModelID?.(model, { existing: (id) => id === "route-llm" ? {} as any : undefined })).toBeUndefined();
  expect(abacus.sourceID?.(model)).toBe("route-llm");
});

test("reasoning follows the feed's thinking flag and preserves authored controls", () => {
  const authored = {
    base_model: "anthropic/claude-opus-5-5",
    reasoning: true,
    reasoning_options: [],
  } as any;
  const silent = buildAbacusModel(
    abacusModel({ id: "claude-opus-5-5", provider: "anthropic", thinking: undefined }),
    authored,
  );
  expect(silent?.model).toMatchObject({ reasoning_options: [] });
  expect(silent?.model).not.toHaveProperty("reasoning");

  const off = buildAbacusModel(abacusModel({ thinking: false }));
  expect(off?.model).toMatchObject({ reasoning: false });
  expect(off?.header).toContain("# RouteLLM thinking: False");
});

test("tools follow the feed and preserve authored values when silent", () => {
  const authored = { base_model: "openai/gpt-5.4", tool_call: true } as any;
  expect(buildAbacusModel(abacusModel({ tools: false }), authored)?.model).toMatchObject({ tool_call: false });
  expect(buildAbacusModel(abacusModel({ tools: undefined }), { ...authored, tool_call: false } as any)?.model)
    .toMatchObject({ tool_call: false });
});

test("host limits keep authored extensions only while the feed still states them", () => {
  expect(hostLimit("context_length", 262_144, 1_000_000, undefined)).toEqual({ value: 262_144 });
  expect(hostLimit("max_completion_tokens", 32_768, 30_000, undefined)).toEqual({
    note: "# RouteLLM max_completion_tokens 32768 is above the lab's 30000 cap; the lab limit is inherited.",
  });
  expect(hostLimit("context_length", 1_000_000, 262_144, 1_000_000)).toEqual({
    value: 1_000_000,
    note: "# RouteLLM context_length 1000000 extends the lab's 262144 cap; the authored host limit is kept.",
  });
  expect(hostLimit("context_length", undefined, 1_000_000, 262_144)).toEqual({ value: 262_144 });
  expect(hostLimit("context_length", 1_000_000, 1_000_000, undefined)).toEqual({ value: 1_000_000 });
});

test("a feed limit above the lab cap inherits the lab value", () => {
  const built = buildAbacusModel(abacusModel({
    id: "google/gemma-4-31b-it",
    provider: "google",
    context_length: 262_144,
    max_completion_tokens: 131_072,
  }));
  expect(built?.model).not.toHaveProperty("limit.output");
});

test("a feed limit at or above the lab cap clears a stale authored override", () => {
  const authored = { limit: { context: 1_000_000, output: 65_536 } } as any;
  const built = buildAbacusModel(
    abacusModel({
      id: "google/gemma-4-31b-it",
      provider: "google",
      context_length: 262_144,
      max_completion_tokens: 131_072,
    }),
    authored,
  );
  expect(built?.model).not.toHaveProperty("limit.context");
  expect(built?.model).not.toHaveProperty("limit.output");
});

test("a silent feed keeps authored host limits", () => {
  const authored = { limit: { context: 262_144, output: 65_536 } } as any;
  const built = buildAbacusModel(
    abacusModel({ context_length: undefined, max_completion_tokens: undefined }),
    authored,
  );
  expect(built?.model).toMatchObject({ limit: { context: 262_144, output: 65_536 } });
});

test("an authored host extension survives while the feed states the same value", () => {
  const authored = { limit: { context: 1_000_000 } } as any;
  const built = buildAbacusModel(
    abacusModel({
      id: "Qwen/Qwen3.8-Flash-Next",
      provider: "qwen",
      context_length: 1_000_000,
      input_modalities: ["text", "image", "video"],
    }),
    authored,
  );
  expect(built?.model).toMatchObject({ limit: { context: 1_000_000 } });
});

test("keeps authored cost fields while updating feed-stated rates", () => {
  const authored = {
    base_model: "openai/gpt-5.4",
    cost: { input: 4, output: 20, cache_read: 0.4, cache_write: 5, input_audio: 8 },
  } as any;
  const built = buildAbacusModel(
    abacusModel({
      input_token_rate: "0.000005",
      output_token_rate: "0.00002",
      cached_input_token_rate: undefined,
    }),
    authored,
  );
  expect(built?.model).toMatchObject({
    cost: { input: 5, output: 20, cache_read: 0.4, cache_write: 5, input_audio: 8 },
  });
});

test("preserves authored metadata and capabilities", () => {
  const authored = {
    base_model: "openai/gpt-5.4",
    name: "Custom GPT",
    description: "Custom description",
    status: "deprecated",
    structured_output: true,
    temperature: false,
  } as any;
  const built = buildAbacusModel(abacusModel(), authored);
  expect(built?.model).toMatchObject({
    name: "Custom GPT",
    description: "Custom description",
    status: "deprecated",
    structured_output: true,
    temperature: false,
  });
});

test("a serving-tier variant gets a generated name when no curated name exists", () => {
  const built = buildAbacusModel(abacusModel({
    id: "claude-opus-5-5-fast",
    provider: "anthropic",
    display_name: "Claude Opus 5.5",
    description: "Claude Opus 5.5",
    input_modalities: ["text", "image"],
  }));
  expect(built?.model).toMatchObject({
    base_model: "anthropic/claude-opus-5-5",
    name: "Claude Opus 5.5 Fast",
  });
  expect(built?.model).not.toHaveProperty("description");
  const detailed = buildAbacusModel(abacusModel({
    id: "claude-opus-5-5-fast",
    provider: "anthropic",
    display_name: "Claude Opus 5.5 Fast Lane",
    description: "Fast lane served at a higher rate",
  }));
  expect(detailed?.model).toMatchObject({
    name: "Claude Opus 5.5 Fast Lane",
    description: "Fast lane served at a higher rate",
  });
  const authored = { base_model: "anthropic/claude-opus-5-5", name: "Curated Fast" } as any;
  expect(buildAbacusModel(abacusModel({ id: "claude-opus-5-5-fast", provider: "anthropic" }), authored)?.model)
    .toMatchObject({ name: "Curated Fast" });
});

test("the header mirrors feed fields and records the generic host evidence", () => {
  const built = buildAbacusModel(abacusModel());
  expect(built?.header).toContain("# RouteLLM input_modalities: [\"text\",\"image\"]");
  expect(built?.header).toContain("# RouteLLM tools: True");
  expect(built?.header).toContain("abacus.ai/help/route-llm/chat-completions");
});

test("parses only text-generation rows and refuses an empty feed", () => {
  const row = abacusModel();
  expect(abacus.parseModels({
    data: [row, abacusModel({ id: "some-image-model", model_type: "image_generation" })],
  })).toEqual([row]);
  expect(() => abacus.parseModels({ data: [] })).toThrow();
});

test("rejects invalid feed rates", () => {
  for (const rate of ["", "abc", "NaN", -1]) {
    expect(AbacusResponse.safeParse({ data: [abacusModel({ input_token_rate: rate })] }).success).toBe(false);
  }
  const built = buildAbacusModel(abacusModel({
    input_token_rate: undefined,
    output_token_rate: undefined,
    cached_input_token_rate: undefined,
  }));
  expect(built?.model).not.toHaveProperty("cost");
});

test("a region-prefixed GPT-5+ id gets the freeform evidence", () => {
  const built = buildAbacusModel(abacusModel({ id: "us.openai.gpt-5.4", provider: "openai" }));
  expect(built?.header).toContain("abacus.ai/help/route-llm/chat-completions");
});
