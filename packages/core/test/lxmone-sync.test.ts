import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, spyOn, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { groups, providers, syncProvider } from "../src/sync/index.js";
import {
  buildLxmoneModel,
  lxmone,
  mapLxmoneThinking,
  parseLxmoneModels,
  type LxmoneModel,
} from "../src/sync/providers/lxmone.js";

function source(overrides: Partial<LxmoneModel> = {}, name = "glm-5.3"): LxmoneModel {
  return {
    name,
    purpose: "language",
    billing_mode: "token",
    available: true,
    protocol_id: "openai-chat",
    capabilities: {
      thinking: {
        mode: "levels",
        levels: ["off", "high", "max"],
        default: "high",
        switch: { kind: "effort-none" },
        intensity: { kind: "effort", field: "reasoning_effort", values: { max: "xhigh" } },
      },
    },
    pricing_usd: {
      currency: "USD",
      billing_mode: "token",
      unit: "per_1m_tokens",
      input_per_1m_usd: 0.353,
      output_per_1m_usd: 1.2353,
    },
    ...overrides,
  };
}

const many = (count: number) => Array.from({ length: count }, (_, index) => source({}, `model-${index}`));

test("lxmone sync is registered under aggregators", () => {
  expect(providers.lxmone).toBe(lxmone);
  expect(groups.aggregators).toContain("lxmone");
});

test("fetches the public live catalog without credentials", async () => {
  const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ code: 0, data: { models: [] } }));
  try {
    await lxmone.fetchModels();
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://lxmone.xyz/api/v1/docs/model-catalog?lang=en");
  } finally {
    fetcher.mockRestore();
  }
});

test("rejects short lists, non-zero codes, and duplicate IDs", () => {
  expect(parseLxmoneModels({ code: 0, data: { models: many(10) } })).toHaveLength(10);
  expect(() => parseLxmoneModels({ code: 0, data: { models: many(9) } })).toThrow("too few language models");
  expect(() => parseLxmoneModels({ code: 1, data: { models: many(10) } })).toThrow();
  expect(() => parseLxmoneModels({ code: 0, data: { models: [...many(10), source({}, "model-0")] } })).toThrow(
    "duplicate",
  );
});

test("filters non-language entries out during parsing", () => {
  const image = { name: "image-gen-1", purpose: "image", available: true };
  const parsed = parseLxmoneModels({ code: 0, data: { models: [image, ...many(10)] } });
  expect(parsed).toHaveLength(10);
  expect(parsed.some((row) => row.name === "image-gen-1")).toBe(false);
});

test("maps thinking controls for toggle, effort-none levels, and always-on effort", () => {
  expect(
    mapLxmoneThinking({
      mode: "toggle",
      levels: ["off", "medium"],
      default: "medium",
      switch: { kind: "thinking-type" },
      intensity: { kind: "none" },
    }),
  ).toEqual({
    reasoningOptions: [{ type: "toggle" }],
    reasoningDefault: { type: "toggle", value: true },
  });

  expect(
    mapLxmoneThinking({
      mode: "levels",
      levels: ["off", "high", "max"],
      default: "high",
      switch: { kind: "effort-none" },
      intensity: { kind: "effort", field: "reasoning_effort", values: { max: "xhigh" } },
    }),
  ).toEqual({
    reasoningOptions: [{ type: "effort", values: ["none", "high", "xhigh"] }],
    reasoningDefault: { type: "effort", value: "high" },
  });

  expect(
    mapLxmoneThinking({
      mode: "always",
      levels: ["low", "medium", "high", "max"],
      default: "medium",
      switch: { kind: "none" },
      intensity: { kind: "effort", field: "reasoning_effort", values: { max: "xhigh" } },
    }),
  ).toEqual({
    reasoningOptions: [{ type: "effort", values: ["low", "medium", "high", "xhigh"] }],
    reasoningDefault: { type: "effort", value: "medium" },
  });

  expect(mapLxmoneThinking({ mode: "none" })).toBeUndefined();
});

test("updates prices and reasoning controls while preserving authored base_model and reasoning_field", () => {
  const authored = {
    base_model: "zhipuai/glm-5.3",
    reasoning_options: [{ type: "effort", values: ["none", "high"] }],
    interleaved: { field: "reasoning_content" },
    cost: { input: 0.4, output: 1.5 },
  } as ExistingModel;

  const built = buildLxmoneModel(source(), authored);
  expect(built.notices).toEqual([]);
  expect(built.model).toEqual({
    base_model: "zhipuai/glm-5.3",
    reasoning_options: [{ type: "effort", values: ["none", "high", "xhigh"] }],
    interleaved: { field: "reasoning_content" },
    cost: { input: 0.353, output: 1.2353 },
  } as never);
  expect(built.v2Set).toEqual({ "capabilities.reasoning.default": { type: "effort", value: "high" } });
});

test("keeps authored prices when catalog reports zero or non-USD pricing", () => {
  const authored = {
    base_model: "zhipuai/glm-5.3",
    cost: { input: 0.353, output: 1.2353 },
  } as ExistingModel;

  const zero = buildLxmoneModel(
    source({ pricing_usd: { currency: "USD", unit: "per_1m_tokens", input_per_1m_usd: 0, output_per_1m_usd: 1.2 } }),
    authored,
  );
  expect(zero.model.cost).toEqual({ input: 0.353, output: 1.2353 });
  expect(zero.notices[0]).toContain("no valid USD");
});

test("reports every available language model in sourceID regardless of pricing or route", () => {
  expect(lxmone.sourceID(source({ available: true }, "glm-5.3"))).toBe("glm-5.3");
  expect(
    lxmone.sourceID(
      source({ available: true, protocol_id: "anthropic-messages", billing_mode: "request", pricing_usd: null }, "claude-x"),
    ),
  ).toBe("claude-x");
  expect(
    lxmone.sourceID(
      source(
        {
          available: true,
          pricing_usd: { currency: "USD", unit: "per_1m_tokens", input_per_1m_usd: 0, output_per_1m_usd: 0 },
        },
        "zero-priced",
      ),
    ),
  ).toBe("zero-priced");
  expect(lxmone.sourceID(source({ available: false }, "retired-model"))).toBeUndefined();
});

test("retains an existing file with a notice when an available model changes protocol or billing mode", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-lxmone-retain-"));
  const repo = path.join(import.meta.dirname, "..", "..", "..");
  const modelsDir = path.join(root, "providers", "lxmone", "models");
  try {
    await mkdir(modelsDir, { recursive: true });
    await mkdir(path.join(root, "models", "zhipuai"), { recursive: true });
    await copyFile(path.join(repo, "providers/lxmone/provider.toml"), path.join(modelsDir, "../provider.toml"));
    await copyFile(path.join(repo, "models/zhipuai/glm-5.3.toml"), path.join(root, "models/zhipuai/glm-5.3.toml"));
    await copyFile(path.join(repo, "providers/lxmone/models/glm-5.3.toml"), path.join(modelsDir, "glm-5.3.toml"));
    const before = await Bun.file(path.join(modelsDir, "glm-5.3.toml")).text();

    const result = await syncProvider({
      ...lxmone,
      modelsDir,
      async fetchModels() {
        return {
          code: 0,
          data: {
            models: [
              source({ available: true, protocol_id: "anthropic-messages", billing_mode: "request" }, "glm-5.3"),
              ...many(10),
            ],
          },
        };
      },
    });
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 1 });
    expect(result.notices.some((notice) => notice.includes("glm-5.3") && notice.includes("kept as is"))).toBe(true);
    expect(await Bun.file(path.join(modelsDir, "glm-5.3.toml")).text()).toBe(before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("removes models marked unavailable and is idempotent on unchanged files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-lxmone-"));
  const repo = path.join(import.meta.dirname, "..", "..", "..");
  const modelsDir = path.join(root, "providers", "lxmone", "models");
  try {
    await mkdir(modelsDir, { recursive: true });
    await mkdir(path.join(root, "models", "zhipuai"), { recursive: true });
    await mkdir(path.join(root, "models", "deepseek"), { recursive: true });
    await copyFile(path.join(repo, "providers/lxmone/provider.toml"), path.join(modelsDir, "../provider.toml"));
    await copyFile(path.join(repo, "models/zhipuai/glm-5.3.toml"), path.join(root, "models/zhipuai/glm-5.3.toml"));
    await copyFile(
      path.join(repo, "models/deepseek/deepseek-v4.1-flash.toml"),
      path.join(root, "models/deepseek/deepseek-v4.1-flash.toml"),
    );
    await copyFile(path.join(repo, "providers/lxmone/models/glm-5.3.toml"), path.join(modelsDir, "glm-5.3.toml"));
    await copyFile(
      path.join(repo, "providers/lxmone/models/deepseek-v4.1-flash.toml"),
      path.join(modelsDir, "deepseek-v4.1-flash.toml"),
    );

    const ds = source(
      {
        capabilities: {
          thinking: {
            mode: "toggle",
            levels: ["off", "medium"],
            default: "medium",
            switch: { kind: "thinking-type" },
            intensity: { kind: "none" },
          },
        },
        pricing_usd: {
          currency: "USD",
          billing_mode: "token",
          unit: "per_1m_tokens",
          input_per_1m_usd: 0.0441,
          output_per_1m_usd: 0.1764,
        },
      },
      "deepseek-v4.1-flash",
    );

    const first = await syncProvider({
      ...lxmone,
      modelsDir,
      async fetchModels() {
        return { code: 0, data: { models: [source(), ds, ...many(10)] } };
      },
    });
    expect(first).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 2 });

    const second = await syncProvider({
      ...lxmone,
      modelsDir,
      async fetchModels() {
        return { code: 0, data: { models: [source(), { ...ds, available: false }, ...many(10)] } };
      },
    });
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 1, unchanged: 1 });
    expect(await Bun.file(path.join(modelsDir, "deepseek-v4.1-flash.toml")).exists()).toBe(false);
    expect(await Bun.file(path.join(modelsDir, "glm-5.3.toml")).text()).toContain(
      'compatibility = { reasoning_field = "reasoning_content" }',
    );

    const third = await syncProvider({
      ...lxmone,
      modelsDir,
      async fetchModels() {
        return {
          code: 0,
          data: {
            models: [
              source({
                capabilities: {
                  thinking: {
                    mode: "levels",
                    levels: ["off", "low", "high", "max"],
                    default: "max",
                    switch: { kind: "effort-none" },
                    intensity: { kind: "effort", field: "reasoning_effort", values: { max: "xhigh" } },
                  },
                },
                pricing_usd: {
                  currency: "USD",
                  billing_mode: "token",
                  unit: "per_1m_tokens",
                  input_per_1m_usd: 0.3,
                  output_per_1m_usd: 1.1,
                },
              }),
              ...many(10),
            ],
          },
        };
      },
    });
    expect(third).toMatchObject({ created: 0, updated: 1, deleted: 0, unchanged: 0 });
    const updatedGlm = await Bun.file(path.join(modelsDir, "glm-5.3.toml")).text();
    expect(updatedGlm).toContain("# Source: https://lxmone.xyz/api/v1/docs/model-catalog?lang=en");
    expect(updatedGlm).toContain('compatibility = { reasoning_field = "reasoning_content" }');
    expect(updatedGlm).toContain('effort = ["none", "low", "high", "xhigh"]');
    expect(updatedGlm).toContain('default = { type = "effort", value = "xhigh" }');
    expect(updatedGlm).toContain("price = 0.3");
    expect(updatedGlm).toContain("price = 1.1");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
