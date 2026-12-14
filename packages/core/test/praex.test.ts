import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, type ExistingModel } from "../src/sync/index.js";
import {
  fetchPraexModels,
  parsePraexModels,
  perMillion,
  praex,
  type PraexModel,
} from "../src/sync/providers/praex.js";

const REPO = path.join(import.meta.dir, "../../..");

function model(overrides: Partial<PraexModel> = {}): PraexModel {
  return {
    id: "velox-iv",
    hugging_face_id: "praex/Velox-IV",
    name: "Velox IV",
    input_modalities: ["text", "image"],
    output_modalities: ["text"],
    context_length: 131_072,
    max_output_length: 16_384,
    pricing: {
      prompt: "0.00000015",
      completion: "0.0000015",
    },
    supported_sampling_parameters: ["temperature", "top_p", "top_k", "max_tokens"],
    supported_features: ["tools", "reasoning"],
    is_ready: true,
    ...overrides,
  };
}

function response(data: PraexModel[], overrides: Record<string, unknown> = {}) {
  return {
    object: "list",
    currency: "USD",
    unit: "token",
    data,
    ...overrides,
  };
}

async function copyShippedVelox(dir: string) {
  const modelsDir = path.join(dir, "providers/praex/models");
  await mkdir(modelsDir, { recursive: true });
  await mkdir(path.join(dir, "models/praex"), { recursive: true });
  await Bun.write(
    path.join(modelsDir, "velox-iv.toml"),
    Bun.file(path.join(REPO, "providers/praex/models/velox-iv.toml")),
  );
  await Bun.write(
    path.join(dir, "models/praex/velox-iv.toml"),
    Bun.file(path.join(REPO, "models/praex/velox-iv.toml")),
  );
  return modelsDir;
}

test("praex is registered and runs with the direct providers", () => {
  expect(providers.praex).toBe(praex);
  expect(groups.direct).toContain("praex");
});

test("converts per-token USD strings to USD per million tokens", () => {
  expect(perMillion("0.00000015")).toBe(0.15);
  expect(perMillion("0.0000015")).toBe(1.5);
  expect(perMillion("0.000000075")).toBe(0.075);
  expect(perMillion("0")).toBe(0);
  expect(perMillion("0.00000000")).toBe(0);
  expect(perMillion("")).toBeUndefined();
  expect(perMillion("   ")).toBeUndefined();
  expect(perMillion(undefined)).toBeUndefined();
  expect(perMillion("-0.000001")).toBeUndefined();
  expect(perMillion("not-a-number")).toBeUndefined();
});

test("parses the public Praex pricing catalog and fails closed on invalid or all-unready feeds", () => {
  const rows = [
    model(),
    model({ id: "faber-iii", context_length: undefined, max_output_length: undefined, pricing: {}, is_ready: false }),
  ];
  expect(parsePraexModels(response(rows))).toEqual(rows);
  expect(() => parsePraexModels(response([]))).toThrow();
  expect(() => parsePraexModels(response([model({ is_ready: false })]))).toThrow(/no ready models/i);
  expect(() => parsePraexModels(response([model()], { currency: "EUR" }))).toThrow();
  expect(() => parsePraexModels(response([model()], { unit: "mtok" }))).toThrow();
});

test("fetches the Praex pricing endpoint without authentication", async () => {
  let request: string | URL | undefined;
  const fetcher = async (input: string | URL | Request) => {
    request = input as string | URL;
    return Response.json(response([model()]));
  };

  await expect(fetchPraexModels(fetcher as unknown as typeof fetch)).resolves.toEqual(response([model()]));
  expect(String(request)).toBe("https://api.praex.ai/v1/pricing");
});

test("ignores unready entries silently and reports ready remote-only models without creating files", () => {
  const unready = model({ id: "faber-iii", pricing: {}, is_ready: false });
  expect(praex.sourceID(unready)).toBeUndefined();
  expect(praex.translateModel(unready, {
    existing: () => undefined,
    authored: () => undefined,
  })).toBeUndefined();

  const readyNew = model({ id: "faber-iii", is_ready: true });
  expect(praex.sourceID(readyNew)).toBe("faber-iii");
  expect(praex.translateModel(readyNew, {
    existing: () => undefined,
    authored: () => undefined,
  })).toBeUndefined();
  expect(praex.skippedNotice(["faber-iii"])[0]).toContain("`faber-iii`");
});

test("keeps existing cost when a ready model omits pricing", () => {
  const existing: ExistingModel = {
    base_model: "praex/velox-iv",
    limit: { context: 131_072, output: 16_384 },
    cost: { input: 0.15, output: 1.5 },
  };
  const translated = praex.translateModel(model({ pricing: {} }), {
    existing: () => existing,
    authored: () => existing,
  });
  expect(translated && "model" in translated ? translated.model.cost : undefined).toEqual({
    input: 0.15,
    output: 1.5,
  });
});

test("leaves shipped v2 velox-iv file byte-identical on a current catalog", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "praex-sync-"));
  const modelsDir = await copyShippedVelox(dir);
  const filePath = path.join(modelsDir, "velox-iv.toml");
  const before = await Bun.file(filePath).text();

  try {
    const result = await syncProvider({
      ...praex,
      modelsDir,
      async fetchModels() {
        return response([
          model(),
          model({ id: "faber-iii", input_modalities: ["text"], pricing: {}, is_ready: false }),
          model({ id: "lucia-iv", hugging_face_id: "", input_modalities: ["text"], context_length: 262_144, is_ready: false }),
        ]);
      },
    });
    expect(result.created).toBe(0);
    expect(result.updated).toBe(0);
    expect(result.deleted).toBe(0);
    expect(result.unchanged).toBe(1);
    expect(result.notices).toEqual([]);
    expect(await Bun.file(filePath).text()).toBe(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("patches stale limits and prices in place while preserving MIME types, reasoning controls, API tables, and comments", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "praex-sync-"));
  const modelsDir = await copyShippedVelox(dir);
  const filePath = path.join(modelsDir, "velox-iv.toml");
  const original = await Bun.file(filePath).text();
  await Bun.write(
    filePath,
    original.replace("output = 16_384", "output = 8_192").replace("price = 0.15", "price = 0.2"),
  );

  try {
    const result = await syncProvider({
      ...praex,
      modelsDir,
      async fetchModels() {
        return response([model()]);
      },
    });
    expect(result.updated).toBe(1);
    expect(result.deleted).toBe(0);
    const after = await Bun.file(filePath).text();
    expect(after).toContain("# Sources (accessed 2026-12-14):");
    expect(after).toContain("output = 16_384");
    expect(after).toContain("price = 0.15");
    expect(after).toContain('input = ["text", "image/png", "image/jpeg", "image/webp", "image/gif"]');
    expect(after).toContain('reasoning = { supported = true, default = { type = "effort", value = "none" }, effort = ["none", "low", "medium", "high"] }');
    expect(after).toContain('compatibility = { reasoning_field = "reasoning_content" }');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("updates modalities when the feed drops image support", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "praex-sync-"));
  const modelsDir = await copyShippedVelox(dir);
  const filePath = path.join(modelsDir, "velox-iv.toml");

  try {
    const result = await syncProvider({
      ...praex,
      modelsDir,
      async fetchModels() {
        return response([model({ input_modalities: ["text"] })]);
      },
    });
    expect(result.updated).toBe(1);
    const after = await Bun.file(filePath).text();
    expect(after).toContain('input = ["text"]');
    expect(after).not.toContain("image/png");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deletes retired or no-longer-ready local models while keeping ready ones", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "praex-sync-"));
  const modelsDir = await copyShippedVelox(dir);
  await Bun.write(
    path.join(modelsDir, "velox-iii.toml"),
    Bun.file(path.join(REPO, "providers/praex/models/velox-iv.toml")),
  );
  await Bun.write(
    path.join(modelsDir, "faber-iii.toml"),
    Bun.file(path.join(REPO, "providers/praex/models/velox-iv.toml")),
  );

  try {
    const result = await syncProvider({
      ...praex,
      modelsDir,
      async fetchModels() {
        return response([
          model(),
          model({ id: "faber-iii", is_ready: false }),
        ]);
      },
    });
    expect(result.deleted).toBe(2);
    expect(result.unchanged).toBe(1);
    expect(await Bun.file(path.join(modelsDir, "velox-iv.toml")).exists()).toBe(true);
    expect(await Bun.file(path.join(modelsDir, "velox-iii.toml")).exists()).toBe(false);
    expect(await Bun.file(path.join(modelsDir, "faber-iii.toml")).exists()).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
