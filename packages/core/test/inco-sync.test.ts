import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, syncProviderMatrix, type SyncedV2Model } from "../src/sync/index.js";
import {
  fetchIncoModels,
  inco,
  incoBaseModel,
  incoReasoning,
  IncoResponse,
  INCO_ENDPOINT,
  type IncoModel,
} from "../src/sync/providers/inco.js";

function model(overrides: Partial<IncoModel> = {}): IncoModel {
  return IncoResponse.parse({
    object: "list",
    data: [{
      id: "deepseek-v4.1-flash",
      object: "model",
      context_length: 1_048_576,
      pricing: { input: 0.3, cached_input: 0.006, output: 1.2 },
      reasoning: {
        modes: { supported: ["enabled", "disabled"], default: "enabled" },
        efforts: { supported: ["none", "low", "high", "max"], default: "high" },
      },
      modalities: { input: ["text", "image"], output: ["text"] },
      model_card_url: "https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214",
      ...overrides,
    }],
  }).data[0]!;
}

function translate(source: IncoModel, existing?: Record<string, unknown>) {
  const result = inco.translateModel(source, {
    existing: () => undefined,
    authored: () => undefined,
    v2: () => existing,
  });
  if (result === undefined || !("v2" in result)) throw new Error("expected a v2 translation");
  return result as SyncedV2Model;
}

test("Inco is registered for scheduled sync and fetches its public catalog without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === inco.id)).toBe(true);
  let request: Request | undefined;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    return Response.json({ object: "list", data: [model()] });
  }) as unknown as typeof fetch;
  await fetchIncoModels(fetcher);
  expect(request!.url).toBe(INCO_ENDPOINT);
  expect(request!.headers.get("authorization")).toBeNull();

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  expect(fetchIncoModels(unavailable)).rejects.toThrow("503");
});

test("empty, duplicate and malformed Inco catalogs fail before any catalog writes", () => {
  expect(() => IncoResponse.parse({ object: "list", data: [] })).toThrow("empty catalog");
  expect(() => IncoResponse.parse({ object: "list", data: [model(), model()] })).toThrow("duplicate model IDs");
  expect(() => IncoResponse.parse({
    object: "list",
    data: [{ ...model(), pricing: { input: -1, output: 1 } }],
  })).toThrow();
  expect(() => IncoResponse.parse({
    object: "list",
    data: [{ ...model(), context_length: -1 }],
  })).toThrow();
});

test("model card URLs resolve to lab base models", () => {
  expect(incoBaseModel(model())).toBe("deepseek/deepseek-v4.1-flash-1214");
  expect(incoBaseModel(model({ model_card_url: "https://huggingface.co/zai-org/GLM-5.3-Flash" })))
    .toBe("zhipuai/glm-5.3-flash");
  expect(incoBaseModel(model({ model_card_url: "https://huggingface.co/MiniMaxAI/MiniMax-M3.1-Flash" })))
    .toBe("minimax/MiniMax-M3.1-Flash");
  expect(incoBaseModel(model({ model_card_url: undefined }))).toBeUndefined();
});

test("reasoning controls follow catalog efforts, with live Kimi and MiniMax overrides", () => {
  expect(incoReasoning(model(), "deepseek/deepseek-v4.1-flash-1214", undefined)?.control).toEqual({
    supported: true,
    default: { type: "effort", value: "high" },
    effort: ["none", "low", "high", "max"],
  });

  const glm = model({
    id: "glm-5.3-flash",
    pricing: { input: 0.15, cached_input: 0.03, output: 0.5 },
    reasoning: {
      modes: { supported: ["enabled"], default: "enabled" },
      efforts: { supported: ["low", "high", "max"], default: "max" },
    },
    modalities: { input: ["text", "image", "video"], output: ["text"] },
    model_card_url: "https://huggingface.co/zai-org/GLM-5.3-Flash",
  });
  const glmResult = translate(glm);
  expect(glmResult.v2.capabilities).toMatchObject({
    reasoning: { supported: true, default: { type: "effort", value: "max" }, effort: ["low", "high", "max"] },
  });
  expect(glmResult.v2.modalities).toEqual({
    input: ["text", "image/jpeg", "image/png", "video/mp4", "video/x-matroska", "video/quicktime"],
    output: ["text"],
  });

  const kimiFast = model({
    id: "kimi-k3.1-pro:fast",
    pricing: { input: 4, cached_input: 0.2, output: 20 },
    reasoning: {
      modes: { supported: ["enabled"], default: "enabled" },
      efforts: { supported: ["low", "high", "max"], default: "max" },
    },
    modalities: { input: ["text", "image"], output: ["text"] },
    model_card_url: "https://huggingface.co/moonshotai/Kimi-K3.1-Pro",
  });
  const fast = translate(kimiFast);
  expect(fast.v2.capabilities).toMatchObject({
    reasoning: { supported: true, default: { type: "effort", value: "max" }, effort: ["none", "low", "high", "max"] },
  });
  expect(fast.header).toContain("reasoning_effort=none returned no reasoning_content");
  expect(fast.v2.modalities).toEqual({
    input: ["text", "image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp", "image/heic", "image/heif"],
    output: ["text"],
  });

  const standard = translate(model({ ...kimiFast, id: "kimi-k3.1-pro:standard", reasoning: null }));
  expect(standard.v2.capabilities).toMatchObject({
    reasoning: { supported: true, default: { type: "effort", value: "max" }, effort: ["none", "low", "high", "max"] },
  });

  const minimax = model({
    id: "minimax-m3.1-flash",
    pricing: { input: 0.15, cached_input: 0.03, output: 0.6 },
    reasoning: {
      modes: { supported: ["enabled", "adaptive", "disabled"], default: "adaptive" },
      efforts: { supported: ["low", "medium", "high", "xhigh", "max"], default: "max" },
    },
    modalities: { input: ["text", "image", "video"], output: ["text"] },
    model_card_url: "https://huggingface.co/MiniMaxAI/MiniMax-M3.1-Flash",
  });
  const minimaxResult = translate(minimax);
  expect(minimaxResult.v2.capabilities).toMatchObject({
    reasoning: {
      supported: true,
      toggle: true,
      effort: ["low", "medium", "high", "xhigh", "max"],
    },
  });
  expect(minimaxResult.header).toContain("# Toggle: thinking.type = enabled|adaptive|disabled");
  expect(minimaxResult.v2.modalities).toBeUndefined();
});

test("catalog entries the module cannot translate are preserved and routed to missing-model issues", () => {
  const imageModel = model({
    id: "image-model",
    modalities: { input: ["text"], output: ["image"] },
  });
  expect(inco.sourceID?.(imageModel)).toBeUndefined();
  expect(inco.missingModelID?.(imageModel)).toBe("image-model");
});

test("sync owns catalog fields, preserves hand-authored fields, skips creates and removes retired models", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-inco-"));
  const modelsDir = path.join(root, "providers/inco/models");
  try {
    await mkdir(modelsDir, { recursive: true });
    await copyFile("providers/inco/provider.toml", path.join(root, "providers/inco/provider.toml"));
    for (const lab of [
      "models/deepseek/deepseek-v4.1-flash-1214.toml",
      "models/zhipuai/glm-5.3-flash.toml",
    ]) {
      await mkdir(path.dirname(path.join(root, lab)), { recursive: true });
      await copyFile(lab, path.join(root, lab));
    }

    await writeFile(path.join(modelsDir, "deepseek-v4.1-flash.toml"), `schema = 2
base_model = "deepseek/deepseek-v4.1-flash-1214"

[capabilities]
reasoning = { supported = true, effort = ["low"] }
structured_output = true

[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }

[cost.text.input]
price = 99

[cost.text.output]
price = 99
`);
    await writeFile(path.join(modelsDir, "retired.toml"), `schema = 2
base_model = "deepseek/deepseek-v4.1-flash-1214"

[capabilities]
reasoning = { supported = true }

[cost.text.input]
price = 1

[cost.text.output]
price = 2
`);
    await writeFile(path.join(modelsDir, "image-model.toml"), `schema = 2
base_model = "deepseek/deepseek-v4.1-flash-1214"

[capabilities]
reasoning = { supported = true }

[cost.text.input]
price = 1

[cost.text.output]
price = 2
`);

    const glm = model({
      id: "glm-5.3-flash",
      pricing: { input: 0.15, cached_input: 0.03, output: 0.5 },
      reasoning: {
        modes: { supported: ["enabled"], default: "enabled" },
        efforts: { supported: ["low", "high", "max"], default: "max" },
      },
      modalities: { input: ["text", "image", "video"], output: ["text"] },
      model_card_url: "https://huggingface.co/zai-org/GLM-5.3-Flash",
    });
    const imageModel = model({
      id: "image-model",
      modalities: { input: ["text"], output: ["image"] },
    });
    const provider = {
      ...inco,
      modelsDir,
      fetchModels: async () => ({ object: "list", data: [model(), glm, imageModel] }),
    };

    const first = await syncProvider(provider, { openIssues: false, dir: root });
    expect(first).toMatchObject({ created: 0, updated: 1, deleted: 1 });
    expect(first.notices.join("\n")).toContain("glm-5.3-flash");
    expect(await Bun.file(path.join(modelsDir, "glm-5.3-flash.toml")).exists()).toBe(false);
    expect(await Bun.file(path.join(modelsDir, "retired.toml")).exists()).toBe(false);
    expect(await Bun.file(path.join(modelsDir, "image-model.toml")).exists()).toBe(true);

    const updated = Bun.TOML.parse(await Bun.file(path.join(modelsDir, "deepseek-v4.1-flash.toml")).text()) as Record<string, any>;
    expect(updated.cost.text).toEqual({
      input: { price: 0.3, cache: { read: 0.006 } },
      output: { price: 1.2 },
    });
    expect(updated.capabilities).toEqual({
      reasoning: { supported: true, default: { type: "effort", value: "high" }, effort: ["none", "low", "high", "max"] },
      structured_output: true,
      cache: { implicit: true },
    });
    expect(updated.api["chat-completions"].compatibility.reasoning_field).toBe("reasoning_content");
    expect(updated.modalities).toBeUndefined();

    const second = await syncProvider(provider, { openIssues: false, dir: root });
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 2 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
