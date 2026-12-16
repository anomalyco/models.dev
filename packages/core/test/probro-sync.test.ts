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

test("empty, duplicate and malformed catalogs fail before any writes", () => {
  expect(() => ProBroCatalog.parse({ active: [], data: [{ id: "m", kind: "chat" }] })).toThrow("no active models");
  expect(() => ProBroCatalog.parse({ active: ["m"], data: [{ id: "m", kind: "chat" }], rates: { m: "1 / -2" } })).toThrow();
  expect(() => ProBroCatalog.parse({
    active: ["m", "m"],
    data: [{ id: "m", kind: "chat" }],
  })).toThrow("duplicate active");
  expect(() => ProBroCatalog.parse({
    active: ["m"],
    data: [{ id: "m", kind: "chat" }, { id: "m", kind: "chat" }],
  })).toThrow("duplicate catalog");
  expect(ProBroCatalog.parse({
    active: ["m"],
    data: [{ id: "m", kind: "chat" }],
    rates: { m: "0.122 / 0.61", embedding: "0.01" },
  }).active).toEqual(["m"]);
});

test("active chat routes become source models, including zero-priced free routes", () => {
  expect(parseProBroRate("0.122 / 0.61", undefined)).toEqual({ input: 0.122, output: 0.61 });
  expect(parseProBroRate(undefined, "0 / 0")).toEqual({ input: 0, output: 0 });
  expect(parseProBroRate(undefined, "0.5 / 1")).toBeUndefined();
  const models = probro.parseModels({
    active: ["paid", "free", "embedding", "unpriced", "absent"],
    data: [
      { id: "paid", kind: "chat", price: "0.5 / 1.5", modalities: ["image", "text", "file"] },
      { id: "free", kind: "chat", price: "0 / 0" },
      { id: "embedding", kind: "embedding", price: "0.01" },
      { id: "unpriced", kind: "chat", price: "1 / 2" },
      { id: "inactive", kind: "chat", price: "0 / 0" },
    ],
    rates: { paid: "0.5 / 1.5", unpricedMissing: "0 / 0" },
  });
  expect(models).toEqual([
    { id: "free", input: 0, output: 0 },
    { id: "paid", input: 0.5, output: 1.5, modalities: ["text", "image", "pdf"] },
    { id: "unpriced" },
  ]);
  expect(() => probro.parseModels({
    active: ["embedding"],
    data: [{ id: "embedding", kind: "embedding" }],
  })).toThrow("no active chat models");
});

test("resolves ProBro IDs to lab models, including host aliases and dotted versions", () => {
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
  expect(resolveProBroBaseModel("no-such-model-anywhere")).toBeUndefined();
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
