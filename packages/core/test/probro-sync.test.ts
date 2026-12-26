import { expect, test } from "bun:test";

import { groups, syncProviderMatrix } from "../src/sync/index.js";
import {
  buildProBroModel,
  fetchProBroCatalog,
  parseProBroRate,
  ProBroCatalog,
  probro,
  probroV2Set,
  resolveProBroBaseModel,
  resolveProBroBaseModelInfo,
} from "../src/sync/providers/probro.js";

test("ProBro is registered for scheduled sync and reads the public catalog without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === probro.id)).toBe(true);
  expect(groups.aggregators).toContain("probro");
  let request: Request | undefined;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    return Response.json({ active: ["m"], data: [{ id: "m", kind: "chat" }], rates: { m: "1 / 2" } });
  }) as unknown as typeof fetch;
  await fetchProBroCatalog(fetcher);
  expect(request!.url).toBe("https://probro.xyz/v1/catalog");
  expect(request!.headers.get("authorization")).toBeNull();

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  await expect(fetchProBroCatalog(unavailable)).rejects.toThrow("503");
});

test("catalog validation rejects malformed input but tolerates and merges duplicate rows", () => {
  expect(() => ProBroCatalog.parse({ active: [], data: [{ id: "m", kind: "chat" }] })).toThrow("no active models");
  expect(() => ProBroCatalog.parse({ active: ["m"], data: [{ id: "m", kind: "chat" }], rates: { m: "1 / -2" } })).toThrow();
  expect(() => ProBroCatalog.parse({
    active: ["m", "m"],
    data: [{ id: "m", kind: "chat" }],
  })).toThrow("duplicate active");
  expect(() => ProBroCatalog.parse({
    active: ["m"],
    activeUncensored: ["u", "u"],
    data: [{ id: "m", kind: "chat" }, { id: "u", kind: "chat" }],
  })).toThrow("duplicate active uncensored");
  expect(() => ProBroCatalog.parse({
    active: ["m"],
    data: [{ id: "m", kind: "chat" }, { id: "m", kind: "embedding" }],
  })).toThrow("conflicting kinds");
  expect(() => ProBroCatalog.parse({
    active: ["m"],
    data: [{ id: "m", kind: "chat", price: "not-a-price" }],
    rates: {},
  })).toThrow("Invalid ProBro catalog price");
  expect(() => ProBroCatalog.parse({
    active: ["m"],
    activeUncensored: ["m"],
    data: [{ id: "m", kind: "chat" }, { id: "m", kind: "chat" }],
  })).not.toThrow();
});

test("active routes including uncensored models become source models", () => {
  expect(parseProBroRate("0.122 / 0.61", undefined)).toEqual({ input: 0.122, output: 0.61 });
  expect(parseProBroRate("1 / 2", "0.5 / 1")).toEqual({ input: 1, output: 2 });
  expect(parseProBroRate(undefined, "0 / 0")).toEqual({ input: 0, output: 0 });
  expect(parseProBroRate(undefined, "0.5 / 1")).toEqual({ input: 0.5, output: 1 });
  expect(parseProBroRate(undefined, "bad")).toBeUndefined();

  const models = probro.parseModels({
    active: ["paid", "free", "embedding", "unpriced", "absent", "hydra"],
    activeUncensored: ["hidden", "merged"],
    data: [
      { id: "paid", kind: "chat", price: "0.5 / 1.5", modalities: ["image", "text", "file"] },
      { id: "free", kind: "chat", price: "0 / 0" },
      { id: "embedding", kind: "embedding", price: "0.01" },
      { id: "unpriced", kind: "chat", price: "1 / 2" },
      { id: "inactive", kind: "chat", price: "0 / 0" },
      { id: "hidden", kind: "chat", price: "0.2 / 0.4", modalities: ["text"] },
      { id: "merged", kind: "chat", price: "0.6 / 1.2", modalities: ["text", "image"], card: [5, 4, "Merged Model"] },
      { id: "merged", kind: "chat", price: "0.6 / 1.2", modalities: ["text", "file", "image"] },
      { id: "hydra", kind: "chat", price: "0.3 / 0.6", card: [5, 2, "Hydra 1 Flash"] },
    ],
    rates: { paid: "0.5 / 1.5", hidden: "0.25 / 0.5", merged: "0.6 / 1.2" },
  });

  expect(models).toEqual([
    { id: "free", input: 0, output: 0 },
    { id: "hidden", input: 0.25, output: 0.5, modalities: ["text"] },
    { id: "hydra", input: 0.3, output: 0.6, name: "Hydra 1 Flash" },
    { id: "merged", input: 0.6, output: 1.2, modalities: ["text", "image", "pdf"], name: "Merged Model" },
    { id: "paid", input: 0.5, output: 1.5, modalities: ["text", "image", "pdf"] },
    { id: "unpriced", input: 1, output: 2 },
  ]);
  expect(() => probro.parseModels({
    active: ["embedding"],
    data: [{ id: "embedding", kind: "embedding" }],
  })).toThrow("no active chat models");
});

test("resolves ProBro IDs to lab models, including variants and host aliases", () => {
  expect(resolveProBroBaseModel("claude-sonnet-5-5")).toBe("anthropic/claude-sonnet-5-5");
  expect(resolveProBroBaseModel("gpt-6-2-sol")).toBe("openai/gpt-6.2-sol");
  expect(resolveProBroBaseModel("deepseek-v4-1-flash-1214")).toBe("deepseek/deepseek-v4.1-flash-1214");
  expect(resolveProBroBaseModel("qwen3-8-27b")).toBe("alibaba/qwen3.8-27b");
  expect(resolveProBroBaseModel("glm-5-3-flashx-legal")).toBe("zhipuai/glm-5.3-flashx-legal");
  expect(resolveProBroBaseModel("minimax-m3-1-flash")).toBe("minimax/MiniMax-M3.1-Flash");
  expect(resolveProBroBaseModel("minimax-m3")).toBe("minimax/MiniMax-M3");
  expect(resolveProBroBaseModel("gpt-6-2-astra-pro")).toBe("openai/gpt-6.2-astra");
  expect(resolveProBroBaseModel("devstral-2-123b-instruct-2512")).toBe("mistral/devstral-2512");
  expect(resolveProBroBaseModel("nemotron-3-5-bolt-free")).toBe("nvidia/nemotron-3.5-bolt-e4b");
  expect(resolveProBroBaseModel("minimax-m3-1-flash-free")).toBe("minimax/MiniMax-M3.1-Flash");
  expect(resolveProBroBaseModel("gemini-4-helium")).toBe("google/gemini-helium");
  expect(resolveProBroBaseModel("mistral-5-nano")).toBe("mistral/mistral-5-nano");
  expect(resolveProBroBaseModel("gemma-4-31b-gembrain-uncensored")).toBe("google/gemma-4-31b-it");
  expect(resolveProBroBaseModel("abliterated-model-large-flash")).toBe("deepseek/deepseek-v4.1-flash-1017");
  expect(resolveProBroBaseModel("no-such-model-anywhere")).toBeUndefined();

  for (const [id, base] of [
    ["deepseek-v4-1-flash-1214-uncensored", "deepseek/deepseek-v4.1-flash-1214"],
    ["deepseek-v4-1-flash-1214-abliterated", "deepseek/deepseek-v4.1-flash-1214"],
    ["deepseek-v4-1-flash-1214-uncensored-thinking", "deepseek/deepseek-v4.1-flash-1214"],
    ["glm-5-3-uncensored", "zhipuai/glm-5.3"],
    ["glm-5-3-flash-uncensored", "zhipuai/glm-5.3-flash"],
    ["kimi-k3-1-pro-obliterated", "moonshotai/kimi-k3.1-pro"],
    ["qwen4-35b-a3b-abliterated", "alibaba/qwen4-35b-a3b"],
    ["qwen4-35b-a3b-uncensored-tee", "alibaba/qwen4-35b-a3b"],
  ] as const) {
    expect(resolveProBroBaseModel(id)).toBe(base);
  }
  expect(resolveProBroBaseModelInfo("deepseek-v4-1-flash-1214-uncensored-thinking")).toEqual({
    baseModel: "deepseek/deepseek-v4.1-flash-1214",
    nameSuffix: "Uncensored Thinking",
  });
  expect(resolveProBroBaseModel("unfamiliar-manual-alias", "Mistral 5 Nano")).toBe("mistral/mistral-5-nano");
  expect(resolveProBroBaseModel("unfamiliar-manual-alias", "Gemini Helium")).toBe("google/gemini-helium");
});

test("host overrides are only the real differences from the lab model", () => {
  expect(buildProBroModel(
    { id: "deepseek-v4-1-flash-1214", input: 0.366, output: 1.464 },
    undefined,
    "deepseek/deepseek-v4.1-flash-1214",
  )).toEqual({
    base_model: "deepseek/deepseek-v4.1-flash-1214",
    reasoning: true,
    reasoning_options: [
      { type: "toggle" },
      { type: "effort", values: ["low", "high", "max"] },
    ],
    cost: { input: 0.366, output: 1.464 },
    limit: { output: 8_192 },
  });
  expect(buildProBroModel(
    { id: "deepseek-v4-1-flash-1214", input: 0.366, output: 1.464, modalities: ["image", "text"] },
    undefined,
    "deepseek/deepseek-v4.1-flash-1214",
  )).not.toHaveProperty("modalities");
  expect(buildProBroModel(
    { id: "deepseek-v4-1-flash-1214", input: 0.366, output: 1.464, modalities: ["text"] },
    undefined,
    "deepseek/deepseek-v4.1-flash-1214",
  )).toMatchObject({
    modalities: { input: ["text"], output: ["text"] },
  });
  expect(probroV2Set("deepseek/deepseek-v4.1-flash-1214")).toEqual({ "capabilities.top_k": false });

  expect(buildProBroModel(
    { id: "qwen3-coder-next", input: 0.1464, output: 0.976 },
    undefined,
    "alibaba/qwen3-coder-next",
  )).toEqual({
    base_model: "alibaba/qwen3-coder-next",
    cost: { input: 0.1464, output: 0.976 },
    limit: { output: 8_192 },
  });
  expect(probroV2Set("alibaba/qwen3-coder-next")).toEqual({ "capabilities.top_k": false });

  expect(buildProBroModel(
    { id: "gpt-6-2-astra-pro", input: 9.76, output: 48.8 },
    undefined,
    "openai/gpt-6.2-astra",
  )).toMatchObject({
    base_model: "openai/gpt-6.2-astra",
    name: "GPT-6.2 Astra Pro",
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
    cost: { input: 9.76, output: 48.8 },
    limit: { output: 8_192 },
  });
  expect(probroV2Set("openai/gpt-6.2-astra")).toBeUndefined();

  expect(buildProBroModel(
    { id: "qwen3-8-max", input: 1, output: 2 },
    undefined,
    "alibaba/qwen3.8-max",
  )).toMatchObject({
    reasoning: true,
    reasoning_options: [
      { type: "toggle" },
      { type: "effort", values: ["low", "medium", "xhigh"] },
      { type: "budget_tokens", min: 0, max: 262_144 },
    ],
  });
});

test("new lab models and derived checkpoints inherit controls and readable names", () => {
  expect(buildProBroModel(
    { id: "gemini-4-helium", input: 1.83, output: 9.15, modalities: ["text", "image", "audio", "video", "file"] },
    undefined,
  )).toMatchObject({
    base_model: "google/gemini-helium",
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["minimal", "low", "medium", "high", "xhigh"] }],
    cost: { input: 1.83, output: 9.15 },
    limit: { output: 8_192 },
  });
  expect(buildProBroModel(
    { id: "mistral-5-nano", input: 0.1281, output: 0.366, modalities: ["text", "image"] },
    undefined,
  )).toMatchObject({
    base_model: "mistral/mistral-5-nano",
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
    cost: { input: 0.1281, output: 0.366 },
  });
  expect(buildProBroModel(
    { id: "deepseek-v4-1-flash-1214-uncensored", input: 0.2013, output: 0.8052, modalities: ["image", "text"] },
    undefined,
  )).toMatchObject({
    base_model: "deepseek/deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash 1214 Uncensored",
    cost: { input: 0.2013, output: 0.8052 },
    limit: { output: 8_192 },
  });
  expect(buildProBroModel(
    {
      id: "deepseek-v4-1-flash-1214-uncensored-thinking",
      name: "DeepSeek V4.1 Flash 1214 Uncensored Thinking",
      input: 0.183,
      output: 0.732,
      modalities: ["text"],
    },
    undefined,
  )).toMatchObject({
    base_model: "deepseek/deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash 1214 Uncensored Thinking",
    modalities: { input: ["text"], output: ["text"] },
    cost: { input: 0.183, output: 0.732 },
  });
  expect(buildProBroModel(
    { id: "gemma-4-31b-gembrain-uncensored", input: 0.37332, output: 0.37332, modalities: ["image", "text"] },
    undefined,
  )).toMatchObject({
    base_model: "google/gemma-4-31b-it",
    name: "Gemma 4 31B Gembrain Uncensored",
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["none", "high"] }],
    cost: { input: 0.37332, output: 0.37332 },
  });
});

test("Hydra 1 Flash is written as a complete host model", () => {
  const translated = probro.translateModel(
    { id: "hydra-1-flash", input: 0.183, output: 0.61, name: "Hydra 1 Flash", modalities: ["text"] },
    { existing: () => undefined, authored: () => undefined },
  );
  expect(translated).toMatchObject({
    id: "hydra-1-flash",
    v2: {
      schema: 2,
      name: "Hydra 1 Flash",
      open_weights: true,
      release_date: "2026-12-17",
      modalities: { input: ["text"], output: ["text"] },
      capabilities: {
        tools: { supported: true },
        reasoning: { supported: true, effort: ["low", "high", "max"] },
        structured_output: false,
      },
      limit: { context: 1_048_576, output: 8_192 },
      cost: {
        text: {
          input: { price: 0.183 },
          output: { price: 0.61 },
        },
      },
    },
  });
  expect((translated as { header?: string }).header).toContain("probro.xyz/v1/catalog");
  expect(probro.translateModel(
    { id: "hydra-1-flash" },
    { existing: () => undefined, authored: () => undefined },
  )).toBeUndefined();
});

test("headers carry toggle wire paths and modality overrides use the lab's exact MIME types", () => {
  const translated = probro.translateModel(
    { id: "qwen3-8-max", input: 1, output: 2, modalities: ["text", "file", "image"] },
    { existing: () => undefined, authored: () => undefined },
  )!;
  expect(translated.header).toContain("# Toggle: enable_thinking true|false");
  expect(translated.header).toContain("# Effort: reasoning_effort = low|medium|xhigh");
  const exact = translated.v2Set?.["modalities.input"];
  expect(typeof exact).toBe("function");
  const mapped = (exact as (values: string[]) => string[])(["text", "image", "application/pdf"]);
  expect(mapped).toContain("image/jpeg");
  expect(mapped).toContain("application/pdf");
  expect(mapped).not.toContain("text/plain");
});

test("skips unresolved new models and preserves an existing base link and price", () => {
  expect(probro.translateModel(
    { id: "no-such-model-anywhere", input: 1, output: 2 },
    { existing: () => undefined, authored: () => undefined },
  )).toBeUndefined();
  expect(probro.missingModelID!({ id: "no-such-model-anywhere" })).toBe("no-such-model-anywhere");

  const translated = probro.translateModel(
    { id: "legacy-alias" },
    {
      existing: () => undefined,
      authored: (id) => id === "legacy-alias"
        ? { base_model: "openai/gpt-6.2-sol", cost: { input: 1.5, output: 3 } }
        : undefined,
    },
  );
  expect(translated).toMatchObject({
    id: "legacy-alias",
    model: {
      base_model: "openai/gpt-6.2-sol",
      cost: { input: 1.5, output: 3 },
    },
  });
});
