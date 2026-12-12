import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, type SyncProvider } from "../src/sync/index.js";
import { hemmingwayCloud, type HemmingwayCloudModel } from "../src/sync/providers/hemmingway-cloud.js";

const REPO = path.join(import.meta.dirname, "..", "..", "..");
const SHIPPED_DIR = path.join(REPO, "providers", "hemmingway-cloud", "models");
const LAB_DIR = path.join(REPO, "models");

type Table = Record<string, any>;

const SHIPPED = Object.fromEntries(
  readdirSync(SHIPPED_DIR)
    .filter((file) => file.endsWith(".toml"))
    .map((file) => {
      const text = readFileSync(path.join(SHIPPED_DIR, file), "utf8");
      return [file.slice(0, -5), { text, toml: Bun.TOML.parse(text) as Table }];
    }),
);

function liveCatalog(overrides: Record<string, Partial<HemmingwayCloudModel>> = {}) {
  const base: HemmingwayCloudModel[] = [
    {
      id: "qwen4-35b",
      object: "model",
      owned_by: "hemmingway-cloud",
      name: "Qwen4 35B",
      coming_soon: false,
      context_length: 1_048_576,
      max_output_tokens: 65_536,
      modalities: ["text", "image"],
      pricing: {
        prompt: "0.0000003",
        cached_prompt: "0.00000006",
        completion: "0.000001",
        input_per_million_usd: 0.3,
        cached_input_per_million_usd: 0.06,
        output_per_million_usd: 1,
      },
    },
    {
      id: "hemmingway-1.5",
      object: "model",
      owned_by: "hemmingway-cloud",
      name: "Hemmingway-1.5",
      coming_soon: false,
      context_length: 262_144,
      max_output_tokens: 32_768,
      modalities: ["text", "image"],
      pricing: {
        prompt: "0.00000072",
        cached_prompt: "0.000000072",
        completion: "0.0000027",
        input_per_million_usd: 0.72,
        cached_input_per_million_usd: 0.072,
        output_per_million_usd: 2.7,
      },
    },
    {
      id: "hemmingway-1",
      object: "model",
      owned_by: "hemmingway-cloud",
      name: "Hemmingway-1",
      coming_soon: false,
      context_length: 262_144,
      max_output_tokens: 32_768,
      modalities: ["text", "image"],
      pricing: {
        prompt: "0.00000072",
        cached_prompt: "0.000000072",
        completion: "0.0000027",
        input_per_million_usd: 0.72,
        cached_input_per_million_usd: 0.072,
        output_per_million_usd: 2.7,
      },
    },
    {
      id: "hemmingway-script",
      object: "model",
      owned_by: "hemmingway-cloud",
      name: "Hemmingway-Script",
      coming_soon: false,
      context_length: 262_144,
      max_output_tokens: 32_768,
      modalities: ["text"],
      pricing: {
        prompt: "0.00000072",
        cached_prompt: "0.000000072",
        completion: "0.0000027",
        input_per_million_usd: 0.72,
        cached_input_per_million_usd: 0.072,
        output_per_million_usd: 2.7,
      },
    },
    {
      id: "hy4-flash",
      object: "model",
      owned_by: "hemmingway-cloud",
      name: "Hy4 Flash",
      coming_soon: true,
      context_length: 1_048_576,
      max_output_tokens: 65_536,
      modalities: ["text", "image"],
      pricing: {
        prompt: null,
        cached_prompt: null,
        completion: null,
        input_per_million_usd: null,
        cached_input_per_million_usd: null,
        output_per_million_usd: null,
      },
    },
    {
      id: "deepseek-v4-flash",
      object: "model",
      owned_by: "hemmingway-cloud",
      name: "DeepSeek V4 Flash",
      coming_soon: true,
      context_length: 1_048_576,
      max_output_tokens: 65_536,
      modalities: ["text", "image"],
      pricing: {
        prompt: null,
        cached_prompt: null,
        completion: null,
        input_per_million_usd: null,
        cached_input_per_million_usd: null,
        output_per_million_usd: null,
      },
    },
  ];
  return {
    object: "list" as const,
    data: base.map((entry) => ({ ...entry, ...overrides[entry.id] })),
  };
}

async function inRoot(ids: string[], run: (modelsDir: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-hemmingway-"));
  const modelsDir = path.join(root, "providers", "hemmingway-cloud", "models");
  await mkdir(modelsDir, { recursive: true });
  try {
    await copyFile(path.join(SHIPPED_DIR, "..", "provider.toml"), path.join(modelsDir, "..", "provider.toml"));
    for (const id of ids) {
      const { text, toml } = SHIPPED[id]!;
      await writeFile(path.join(modelsDir, `${id}.toml`), text);
      const base = toml.base_model as string | undefined;
      if (base === undefined) continue;
      await mkdir(path.join(root, "models", path.dirname(base)), { recursive: true });
      await copyFile(path.join(LAB_DIR, `${base}.toml`), path.join(root, "models", `${base}.toml`));
    }
    await run(modelsDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function hemmingwayAt(modelsDir: string, source: () => unknown): SyncProvider<HemmingwayCloudModel> {
  return { ...hemmingwayCloud, modelsDir, async fetchModels() { return source(); } };
}

const read = (modelsDir: string, id: string) => readFile(path.join(modelsDir, `${id}.toml`), "utf8");

test("hemmingway-cloud is registered in providers and direct group", () => {
  expect(providers["hemmingway-cloud"]).toBe(hemmingwayCloud);
  expect(groups.direct).toContain("hemmingway-cloud");
});

test("shipped files are a fixed point of the live catalog and coming_soon rows are ignored", async () => {
  const ids = Object.keys(SHIPPED);
  await inRoot(ids, async (modelsDir) => {
    const provider = hemmingwayAt(modelsDir, () => liveCatalog());
    for (const result of [await syncProvider(provider), await syncProvider(provider)]) {
      expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: ids.length, notices: [] });
    }
    for (const id of ids) expect(await read(modelsDir, id)).toBe(SHIPPED[id]!.text);
  });
});

test("updates prices and limits while preserving base_model, reasoning controls, cache, MIME modalities, dates, and api tables", async () => {
  const ids = Object.keys(SHIPPED);
  await inRoot(ids, async (modelsDir) => {
    const withKnowledge = `${SHIPPED["hemmingway-1.5"]!.text.replace(
      'release_date = "2026-10-25"',
      'knowledge = "2026-09"\nrelease_date = "2026-10-25"',
    )}`;
    await writeFile(path.join(modelsDir, "hemmingway-1.5.toml"), withKnowledge);

    const catalog = liveCatalog({
      "qwen4-35b": {
        pricing: {
          prompt: "0.00000025",
          cached_prompt: "0.00000005",
          completion: "0.0000009",
          input_per_million_usd: null,
          cached_input_per_million_usd: null,
          output_per_million_usd: null,
        },
        max_output_tokens: 32_768,
      },
      "hemmingway-1.5": {
        context_length: 131_072,
        max_output_tokens: 16_384,
        pricing: {
          input_per_million_usd: 0.5,
          cached_input_per_million_usd: 0.05,
          output_per_million_usd: 2.0,
        },
      },
    });

    const first = await syncProvider(hemmingwayAt(modelsDir, () => catalog));
    expect(first).toMatchObject({ created: 0, updated: 2, deleted: 0, unchanged: 2, notices: [] });

    const qwenText = await read(modelsDir, "qwen4-35b");
    const qwenToml = Bun.TOML.parse(qwenText) as Table;
    expect(qwenToml.base_model).toBe("alibaba/qwen4-35b-a3b");
    expect(qwenToml.modalities.input).toEqual(SHIPPED["qwen4-35b"]!.toml.modalities.input);
    expect(qwenToml.capabilities.reasoning).toEqual(SHIPPED["qwen4-35b"]!.toml.capabilities.reasoning);
    expect(qwenToml.capabilities.cache).toEqual({ implicit: true });
    expect(qwenToml.api["chat-completions"]).toEqual({ compatibility: { reasoning_field: "reasoning_content" } });
    expect(qwenToml.limit.output).toBe(32_768);
    expect(qwenToml.cost.text.input).toEqual({ price: 0.25, cache: { read: 0.05 } });
    expect(qwenToml.cost.text.output).toEqual({ price: 0.9 });

    const h15Text = await read(modelsDir, "hemmingway-1.5");
    const h15Toml = Bun.TOML.parse(h15Text) as Table;
    expect(h15Toml.knowledge).toBe("2026-09");
    expect(h15Toml.release_date).toBe("2026-10-25");
    expect(h15Toml.capabilities.reasoning).toEqual(SHIPPED["hemmingway-1.5"]!.toml.capabilities.reasoning);
    expect(h15Toml.capabilities.cache).toEqual({ implicit: true });
    expect(h15Toml.capabilities.top_p).toBe(true);
    expect(h15Toml.capabilities.top_k).toBe(false);
    expect(h15Toml.api["chat-completions"]).toEqual({ compatibility: { reasoning_field: "reasoning_content" } });
    expect(h15Toml.limit).toEqual({ context: 131_072, output: 16_384 });
    expect(h15Toml.cost.text.input).toEqual({ price: 0.5, cache: { read: 0.05 } });
    expect(h15Toml.cost.text.output).toEqual({ price: 2 });

    const second = await syncProvider(hemmingwayAt(modelsDir, () => catalog));
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 4, notices: [] });
  });
});

test("deletes models no longer available, skips unseen priced models with notice, and refuses empty or duplicate catalogs", async () => {
  const ids = Object.keys(SHIPPED);
  await inRoot(ids, async (modelsDir) => {
    const catalog = liveCatalog();
    // Flip hemmingway-script to coming_soon, make hy4-flash live+priced (unseen locally).
    catalog.data = catalog.data.map((entry) => {
      if (entry.id === "hemmingway-script") return { ...entry, coming_soon: true };
      if (entry.id === "hy4-flash") {
        return {
          ...entry,
          coming_soon: false,
          pricing: { input_per_million_usd: 0.2, cached_input_per_million_usd: 0.04, output_per_million_usd: 0.8 },
        };
      }
      return entry;
    });

    const result = await syncProvider(hemmingwayAt(modelsDir, () => catalog));
    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 1, unchanged: 3 });
    expect(result.files).toEqual([
      { status: "deleted", path: path.join(modelsDir, "hemmingway-script.toml") },
    ]);
    expect(result.notices.join("\n")).toContain("`hy4-flash`");
  });

  expect(() => hemmingwayCloud.parseModels({ object: "list", data: [] })).toThrow();
  expect(() =>
    hemmingwayCloud.parseModels({
      object: "list",
      data: liveCatalog().data.map((entry) => ({ ...entry, coming_soon: true })),
    }),
  ).toThrow();
  expect(() =>
    hemmingwayCloud.parseModels({
      object: "list",
      data: [liveCatalog().data[0]!, liveCatalog().data[0]!],
    }),
  ).toThrow();
});
