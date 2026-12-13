import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import {
  bladecp,
  bladecpFileIDs,
  buildBladecpModel,
  resolveBladecpBaseModel,
  type BladecpModel,
} from "../src/sync/providers/bladecp.js";

const model = (overrides: Partial<BladecpModel> = {}): BladecpModel => ({
  id: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
  name: "DeepSeek-V4.1-Flash-1017",
  contextTokens: 1_048_576,
  maxOutputTokens: 4_095,
  capabilities: ["tools", "reasoning"],
  reasoningEfforts: [],
  inputMicrosPerM: 80_325,
  outputMicrosPerM: 481_950,
  available: true,
  ...overrides,
});

const built = (source: BladecpModel, existing?: ExistingModel) =>
  buildBladecpModel(source, existing, "deepseek/deepseek-v4.1-flash-1017") as unknown as ExistingModel;

test("BladeCP prices are USD micros per million tokens", () => {
  expect(built(model()).cost).toEqual({ input: 0.080325, output: 0.48195 });
});

test("BladeCP points at the lab model and writes only host fields", () => {
  const file = built(model());
  expect(file.base_model).toBe("deepseek/deepseek-v4.1-flash-1017");
  expect(file.name).toBeUndefined();
  expect(file.limit?.output).toBe(4_095);
});

test("BladeCP authors only the input side of modalities and leaves the output side to the lab", () => {
  const vision = buildBladecpModel(model({ capabilities: ["vision"] }), undefined, "deepseek/deepseek-v4.1-flash-1017");
  const text = buildBladecpModel(model({ capabilities: [] }), undefined, "deepseek/deepseek-v4.1-flash-1017");
  for (const file of [vision, text] as unknown as ExistingModel[]) {
    expect((file.modalities as { output?: string[] } | undefined)?.output).toBeUndefined();
  }
  const input = (file: unknown) => ((file as ExistingModel).modalities as { input?: string[] } | undefined)?.input;
  expect(input(vision) ?? ["text", "image"]).toContain("image");
  expect(input(text) ?? ["text"]).not.toContain("image");
});

test("BladeCP reasoning takes the catalog's reasoning_effort levels, low to high, or none at all", () => {
  expect(built(model({ reasoningEfforts: ["high", "low", "auto", "medium"] })).reasoning_options).toEqual([
    { type: "effort", values: ["low", "medium", "high"] },
  ]);
  expect(built(model()).reasoning_options).toEqual([]);
});

test("BladeCP turns off tools the endpoint refuses", () => {
  const file = built(model({ capabilities: [] }));
  expect(file.tool_call).toBe(false);
});

test("BladeCP resolves Hugging Face IDs and keeps a base it already has", () => {
  expect(resolveBladecpBaseModel("deepseek-ai/DeepSeek-V4.1-Flash-1017")).toBe("deepseek/deepseek-v4.1-flash-1017");
  expect(resolveBladecpBaseModel("x/unknown", "deepseek/deepseek-v4.1-flash-1017")).toBe("deepseek/deepseek-v4.1-flash-1017");
  expect(resolveBladecpBaseModel("x/unknown-model-with-no-lab")).toBeUndefined();
});

test("BladeCP keeps a paused model and reports one with no lab model", () => {
  const context = { existing: () => undefined, authored: () => undefined } as never;
  expect(bladecp.translateModel(model({ available: false }), context)).toMatchObject({ id: model().id });
  expect(bladecp.translateModel(model({ id: "x/unknown-model-with-no-lab" }), context)).toBeUndefined();
  expect(bladecp.missingModelID?.(model({ id: "x/unknown-model-with-no-lab" }))).toBe("x/unknown-model-with-no-lab");
});

test("BladeCP keeps a model out of v1 when its lab file is v2-only", () => {
  const base = "google/gemini-nano-banana-3";
  const context = { existing: () => ({ base_model: base }), authored: () => undefined } as never;
  expect(bladecp.translateModel(model({ id: base, capabilities: [] }), context)?.v2Set?.v2_only).toBe(true);
  const plain = { existing: () => undefined, authored: () => undefined } as never;
  expect(bladecp.translateModel(model(), plain)?.v2Set?.v2_only).toBeUndefined();
});

test("BladeCP writes one spelling per lab so no two paths differ only in case", () => {
  const ids = ["qwen/qwen3.7-flash", "Qwen/Qwen3-32B", "inclusionai/ling-3.2-air", "inclusionAI/Ling-3.0-flash", "z-ai/glm-5.2"];
  const files = bladecpFileIDs(ids);
  expect(files.get("qwen/qwen3.7-flash")).toBe("Qwen/qwen3.7-flash");
  expect(files.get("Qwen/Qwen3-32B")).toBe("Qwen/Qwen3-32B");
  expect(files.get("inclusionai/ling-3.2-air")).toBe("inclusionAI/ling-3.2-air");
  expect(files.get("z-ai/glm-5.2")).toBe("z-ai/glm-5.2");
  expect(() => bladecpFileIDs(["qwen/qwen3-32b", "Qwen/Qwen3-32B"])).toThrow();
});

test("BladeCP files a model under its one spelling and finds its lab by the catalog ID", () => {
  const [source] = bladecp.parseModels({
    data: { currency: "USD", models: [model({ id: "deepseek-ai/DeepSeek-V4.1-Flash-1017" }), model({ id: "Deepseek-ai/other" })] },
  });
  const context = { existing: () => undefined, authored: () => undefined } as never;
  expect(bladecp.translateModel(source!, context)).toMatchObject({
    id: "Deepseek-ai/DeepSeek-V4.1-Flash-1017",
    model: { base_model: "deepseek/deepseek-v4.1-flash-1017" },
  });
});

test("BladeCP reports a skipped model by its catalog ID and keeps its file under the file spelling", () => {
  const [, skipped] = bladecp.parseModels({
    data: { currency: "USD", models: [model({ id: "Qwen/Qwen3-32B" }), model({ id: "qwen/qwen-with-no-lab" })] },
  });
  expect(bladecp.sourceID?.(skipped!)).toBe("qwen/qwen-with-no-lab");
  expect(bladecp.missingModelID?.(skipped!)).toBe("Qwen/qwen-with-no-lab");
  expect(bladecp.skippedNotice?.(["qwen/qwen-with-no-lab"])).toEqual([
    "1 BladeCP models have no lab model to point at: `qwen/qwen-with-no-lab`",
  ]);
});

test("BladeCP refuses an empty or non-USD catalog", () => {
  expect(() => bladecp.parseModels({ data: { currency: "USD", models: [] } })).toThrow();
  expect(() => bladecp.parseModels({ data: { currency: "BRL", models: [model()] } })).toThrow();
});
