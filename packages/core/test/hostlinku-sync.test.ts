import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, syncProviderMatrix, type SyncProvider } from "../src/sync/index.js";
import {
  buildHostlinkuCost,
  fetchHostlinkuModels,
  hostlinku,
  type HostlinkuModel,
} from "../src/sync/providers/hostlinku.js";

function makeModel(overrides: Partial<HostlinkuModel> = {}): HostlinkuModel {
  return {
    modelId: "claude-haiku-5-5",
    defaultMode: "performance",
    modes: {
      performance: {
        mode: "performance",
        prices: {
          input: 0.0553,
          output: 0.2765,
          cacheRead: 0.00553,
          cacheWrite5m: 0.069125,
          cacheWrite1h: 0.1106,
          webSearchPer1k: 15.8,
        },
        tiers: [
          {
            minTokens: 100_001,
            input: 0.632,
            output: 3.16,
            cacheRead: 0.0632,
            cacheWrite5m: 0.79,
            cacheWrite1h: 1.264,
          },
        ],
      },
      dedicated: null,
    },
    ...overrides,
  };
}

function fillerModels(count: number, prefix = "filler-"): HostlinkuModel[] {
  return Array.from({ length: count }, (_, index) => makeModel({
    modelId: `${prefix}${index}`,
  }));
}

function fillerCatalogItems(count: number, prefix = "filler-") {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}${index}`,
  }));
}

test("Hostlinku is registered for scheduled sync and fetches its public catalog and pricing without auth", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === hostlinku.id)).toBe(true);

  const requests: Request[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    requests.push(req);
    if (req.url === "https://api.hostlinku.com/api/public/models") {
      return Response.json({
        status: "success",
        data: { items: fillerCatalogItems(10) },
      });
    }
    return Response.json({
      status: "success",
      data: { currency: "USD", unit: "per_1m_tokens", items: fillerModels(10) },
    });
  }) as unknown as typeof fetch;

  await fetchHostlinkuModels(fetcher);
  expect(requests.map((req) => req.url)).toEqual([
    "https://api.hostlinku.com/api/public/models",
    "https://api.hostlinku.com/api/public/pricing",
  ]);
  for (const req of requests) {
    expect(req.headers.get("authorization")).toBeNull();
  }

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  await expect(fetchHostlinkuModels(unavailable)).rejects.toThrow("503");
});

test("only a complete catalog can remove models", () => {
  const pricing = { data: { items: fillerModels(10) } };
  const items = fillerCatalogItems(10);
  for (const data of [
    { items: items.slice(0, 1) },
    { items, total: 11 },
    { items: [...items, items[0]] },
  ]) {
    expect(() => hostlinku.parseModels({ catalog: { data }, pricing })).toThrow("incomplete catalog");
  }
  expect(() => hostlinku.parseModels(pricing)).toThrow();
});

test("buildHostlinkuCost syncs cache-write prices at the exact context threshold", () => {
  const explicitCost = buildHostlinkuCost(makeModel(), {
    cost: {
      text: {
        input: {
          price: 0.0553,
          cache: { read: 0.00553, write: { "5m": 0.069125, "1h": 0.1106 } },
        },
        output: { price: 0.2765 },
      },
      web_search: { price: 15.8 },
    },
  });

  expect(explicitCost).toEqual({
    text: {
      input: {
        price: 0.0553,
        cache: { read: 0.00553, write: { "5m": 0.069125, "1h": 0.1106 } },
        overrides: [
          {
            when: { context: { gte: 100_001 } },
            price: 0.632,
            cache: { read: 0.0632, write: { "5m": 0.79, "1h": 1.264 } },
          },
        ],
      },
      output: {
        price: 0.2765,
        overrides: [
          { when: { context: { gte: 100_001 } }, price: 3.16 },
        ],
      },
    },
    web_search: {
      price: 15.8,
    },
  });
});

test("one catalog uses each model's published rate without key-specific overrides", () => {
  const model = makeModel({
    defaultMode: "dedicated",
    modes: {
      ...makeModel().modes,
      dedicated: { mode: "dedicated", prices: { input: 0.18, output: 0.72, cacheRead: 0.0036 }, tiers: [] },
    },
  });
  const stale = { when: { mode: { equals: "economy" } }, price: 0.1 };
  const cost = buildHostlinkuCost(model, {
    cost: { text: { input: { overrides: [stale] }, output: { overrides: [stale] } } },
  });
  expect(cost).toEqual({
    text: { input: { price: 0.18, cache: { read: 0.0036 } }, output: { price: 0.72 } },
  });
  expect(buildHostlinkuCost({ ...model, defaultMode: "missing" }, {})).toBeUndefined();
});

test("sync preserves unrelated cost fields and overrides", () => {
  const preservedNonOwned = buildHostlinkuCost(makeModel(), {
    cost: {
      multipliers: [{ when: { region: { equals: "eu" } }, multiplier: 1.1 }],
      audio: { input: { price: 10 }, output: { price: 20 } },
      text: {
        input: {
          price: 0.0553,
          cache: { read: 0.00553, write: { "5m": 0.069125, "1h": 0.1106, "24h": 0.2 } },
          overrides: [
            { when: { context: { gte: 100_001 } }, price: 0.5 },
            { when: { service_tier: { equals: "flex" } }, price: 0.02 },
          ],
        },
        output: {
          price: 0.2765,
          reasoning: 0.5,
          overrides: [
            { when: { mode: { equals: "economy" } }, price: 0.08 },
            { when: { service_tier: { equals: "flex" } }, price: 0.1 },
          ],
        },
      },
      web_search: {
        price: 15.8,
        overrides: [{ when: { service_tier: { equals: "flex" } }, price: 8 }],
      },
    },
  });

  expect(preservedNonOwned).toMatchObject({
    multipliers: [{ when: { region: { equals: "eu" } }, multiplier: 1.1 }],
    audio: { input: { price: 10 }, output: { price: 20 } },
    text: {
      output: { reasoning: 0.5 },
      input: { cache: { read: 0.00553, write: { "24h": 0.2, "5m": 0.069125, "1h": 0.1106 } } },
    },
  });
  expect(preservedNonOwned?.text.input.overrides?.at(-1)).toEqual({
    when: { service_tier: { equals: "flex" } },
    price: 0.02,
  });
  expect(preservedNonOwned?.text.output.overrides?.at(-1)).toEqual({
    when: { service_tier: { equals: "flex" } },
    price: 0.1,
  });
  expect(preservedNonOwned?.web_search?.overrides?.at(-1)).toEqual({
    when: { service_tier: { equals: "flex" } },
    price: 8,
  });
});

test("listed models missing from pricing or lacking a priceable mode are retained with a notice while delisted models are removed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hostlinku-sync-"));
  try {
    const modelsDir = path.join(root, "providers", "hostlinku", "models");
    await mkdir(modelsDir, { recursive: true });
    await mkdir(path.join(root, "models", "anthropic"), { recursive: true });
    await mkdir(path.join(root, "models", "xai"), { recursive: true });

    await copyFile(
      path.join(import.meta.dirname, "../../../models/anthropic/claude-haiku-5-5.toml"),
      path.join(root, "models/anthropic/claude-haiku-5-5.toml"),
    );
    await copyFile(
      path.join(import.meta.dirname, "../../../models/xai/grok-4.5.toml"),
      path.join(root, "models/xai/grok-4.5.toml"),
    );
    await copyFile(
      path.join(import.meta.dirname, "../../../providers/hostlinku/provider.toml"),
      path.join(root, "providers/hostlinku/provider.toml"),
    );

    const retainedToml = [
      "# Header preserved",
      "schema = 2",
      'base_model = "anthropic/claude-haiku-5-5"',
      "",
      "[capabilities]",
      "reasoning = { supported = true }",
      "",
      "[cost.text.input]",
      "price = 0.0553",
      "",
      "[cost.text.output]",
      "price = 0.2765",
      "",
    ].join("\n");

    const retiredToml = [
      "schema = 2",
      'base_model = "xai/grok-4.5"',
      "",
      "[cost.text.input]",
      "price = 1",
      "",
      "[cost.text.output]",
      "price = 3",
      "",
    ].join("\n");

    await writeFile(path.join(modelsDir, "claude-haiku-5-5.toml"), retainedToml);
    await writeFile(path.join(modelsDir, "grok-4-5.toml"), retiredToml);
    await writeFile(path.join(modelsDir, "retired-model.toml"), retiredToml);

    const provider: SyncProvider<HostlinkuModel> = {
      ...hostlinku,
      modelsDir,
      async fetchModels() {
        return {
          catalog: {
            status: "success",
            data: {
              items: [
                { id: "claude-haiku-5-5" },
                { id: "grok-4-5" },
                ...fillerCatalogItems(10),
              ],
            },
          },
          pricing: {
            status: "success",
            data: {
              currency: "USD",
              unit: "per_1m_tokens",
              // claude-haiku-5-5 has null modes; grok-4-5 is omitted from pricing while still in catalog
              items: [
                makeModel({ modes: { performance: null } }),
                ...fillerModels(10),
              ],
            },
          },
        };
      },
    };

    const result = await syncProvider(provider);
    expect(result.deleted).toBe(1);
    expect(result.updated).toBe(0);
    expect(result.unchanged).toBe(2);
    expect(result.notices).toContain("Retained claude-haiku-5-5: missing catalog price.");
    expect(result.notices).toContain("Retained grok-4-5: missing catalog price.");
    expect(existsSync(path.join(modelsDir, "retired-model.toml"))).toBe(false);
    expect(await readFile(path.join(modelsDir, "claude-haiku-5-5.toml"), "utf8")).toBe(retainedToml);
    expect(await readFile(path.join(modelsDir, "grok-4-5.toml"), "utf8")).toBe(retiredToml);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
