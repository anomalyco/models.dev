import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, syncProviderMatrix, type ExistingModel } from "../src/sync/index.js";
import {
  buildInferenceModel,
  fetchInferenceModels,
  inference,
  type InferenceModel,
} from "../src/sync/providers/inference.js";

const REPO = path.join(import.meta.dirname, "..", "..", "..");

function inferenceModel(overrides: Partial<InferenceModel> = {}): InferenceModel {
  return {
    id: "deepseek-v4.1-flash",
    context_length: 1_040_000,
    max_output_tokens: 943_718,
    output_modalities: ["text"],
    pricing: {
      prompt: "0.000000103000",
      completion: "0.000000600000",
      input_cache_read: "0.000000007000",
    },
    ...overrides,
  };
}

const existingBase: ExistingModel = {
  base_model: "deepseek/deepseek-v4.1-flash",
  cost: { input: 0.1, output: 0.5, cache_read: 0.01 },
  limit: { context: 1_040_000, output: 65_536 },
};

test("Inference is registered for scheduled sync and fetches its public catalog without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === inference.id)).toBe(true);
  expect(providers.inference).toBe(inference);
  expect(groups.direct).toContain("inference");
  expect(inference.skipCreates).toBe(true);
  expect(inference.deleteMissing).toBe(false);
  expect(inference.trackMissingModels).toBe(false);

  let requestedUrl = "";
  let authHeader: string | null = null;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    requestedUrl = req.url;
    authHeader = req.headers.get("authorization");
    return Response.json({ data: [inferenceModel()] });
  }) as unknown as typeof fetch;

  const response = await fetchInferenceModels(fetcher);
  expect(requestedUrl).toBe("https://api.inference.net/v1/models");
  expect(authHeader).toBeNull();
  expect(response.data).toHaveLength(1);
});

test("buildInferenceModel converts per-token USD prices to per-1M and updates limits while keeping base_model", () => {
  const result = buildInferenceModel(inferenceModel(), existingBase);
  expect(result.cost).toEqual({
    input: 0.103,
    output: 0.6,
    cache_read: 0.007,
  });
  expect(result.limit).toEqual({
    context: 1_040_000,
    output: 943_718,
  });
  expect("base_model" in result && result.base_model).toBe("deepseek/deepseek-v4.1-flash");
});

test("buildInferenceModel drops cache_read when omitted and caps output at context", () => {
  const result = buildInferenceModel(
    inferenceModel({
      context_length: 131_072,
      max_output_tokens: 200_000,
      pricing: { prompt: "0.00000025", completion: "0.000001" },
    }),
    existingBase,
  );
  expect(result.cost).toEqual({ input: 0.25, output: 1 });
  expect(result.limit?.output).toBe(131_072);
});

test("InferenceResponse rejects negative, non-numeric, and duplicate model entries", () => {
  for (const bad of ["", "-0.0001", "NaN", "free"]) {
    expect(() =>
      inference.parseModels({
        data: [inferenceModel({ pricing: { prompt: bad, completion: "0" } })],
      }),
    ).toThrow();
  }
  expect(() =>
    inference.parseModels({ data: [inferenceModel(), inferenceModel()] }),
  ).toThrow("Duplicate Inference model IDs");
});

test("syncProvider updates prices in place, preserves authored fields, skips creates, and retains missing files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sync-inference-"));
  const modelsDir = path.join(root, "providers", "inference", "models");
  try {
    await mkdir(path.join(modelsDir, "moonshotai"), { recursive: true });
    await mkdir(path.join(root, "models", "deepseek"), { recursive: true });
    await mkdir(path.join(root, "models", "moonshotai"), { recursive: true });
    await copyFile(
      path.join(REPO, "providers/inference/provider.toml"),
      path.join(root, "providers/inference/provider.toml"),
    );
    await copyFile(
      path.join(REPO, "models/deepseek/deepseek-v4.1-flash.toml"),
      path.join(root, "models/deepseek/deepseek-v4.1-flash.toml"),
    );
    await copyFile(
      path.join(REPO, "models/moonshotai/kimi-k3.toml"),
      path.join(root, "models/moonshotai/kimi-k3.toml"),
    );
    await copyFile(
      path.join(REPO, "providers/inference/models/deepseek-v4.1-flash.toml"),
      path.join(modelsDir, "deepseek-v4.1-flash.toml"),
    );
    await copyFile(
      path.join(REPO, "providers/inference/models/moonshotai/kimi-k3.toml"),
      path.join(modelsDir, "moonshotai/kimi-k3.toml"),
    );

    const report = await syncProvider(
      {
        ...inference,
        modelsDir,
        async fetchModels() {
          return {
            data: [
              inferenceModel({
                id: "deepseek-v4.1-flash",
                pricing: {
                  prompt: "0.000000120000",
                  completion: "0.000000650000",
                  input_cache_read: "0.000000008000",
                },
              }),
              inferenceModel({ id: "unlisted-new-model" }),
            ],
          };
        },
      },
      { dir: root },
    );

    expect(report).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    expect(report.notices.some((n) => n.includes("unlisted-new-model"))).toBe(true);
    expect(report.notices.some((n) => n.includes("moonshotai/kimi-k3.toml"))).toBe(true);

    const updatedText = await readFile(path.join(modelsDir, "deepseek-v4.1-flash.toml"), "utf8");
    expect(updatedText).toContain('base_model = "deepseek/deepseek-v4.1-flash"');
    expect(updatedText).toContain("price = 0.12");
    expect(updatedText).toContain("price = 0.65");
    expect(updatedText).toContain("cache = { read = 0.008 }");
    expect(updatedText).toContain('reasoning_field = "reasoning_content"');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
