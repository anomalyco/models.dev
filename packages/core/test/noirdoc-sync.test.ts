import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, type SyncProvider } from "../src/sync/index.js";
import {
  buildNoirdocCost,
  EUR_TO_USD,
  eurToUsd,
  noirdoc,
  NoirdocPriceRow,
  parseNoirdocModels,
  selectPrimaryRoute,
  type NoirdocPriceRow as NoirdocPriceRowType,
} from "../src/sync/providers/noirdoc.js";

const REPO = path.join(import.meta.dirname, "..", "..", "..");
const SHIPPED_DIR = path.join(REPO, "providers", "noirdoc", "models");
const LAB_DIR = path.join(REPO, "models");

type Table = Record<string, any>;

function walkTomls(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return walkTomls(path.join(dir, entry.name), rel);
    return entry.name.endsWith(".toml") ? [rel.slice(0, -5)] : [];
  });
}

const SHIPPED = Object.fromEntries(
  walkTomls(SHIPPED_DIR).map((id) => {
    const text = readFileSync(path.join(SHIPPED_DIR, `${id}.toml`), "utf8");
    return [id, { text, toml: Bun.TOML.parse(text) as Table }];
  }),
);

const toEur = (usd: unknown) =>
  typeof usd === "number" ? Math.round((usd / EUR_TO_USD) * 1_000_000) / 1_000_000 : undefined;

function rowFromToml(id: string, cost: Table): NoirdocPriceRowType {
  const input = cost.text?.input;
  const output = cost.text?.output;
  const longIn = input?.overrides?.[0];
  const longOut = output?.overrides?.[0];
  const write = input?.cache?.write;
  const longWrite = longIn?.cache?.write;
  return NoirdocPriceRow.parse({
    public_id: id,
    provider_slug: "primary",
    endpoint_family: "chat",
    price_currency: "EUR",
    price_unit: "per1MTokens",
    price_input: toEur(input?.price),
    price_output: toEur(output?.price),
    price_cache_read: toEur(input?.cache?.read),
    price_cache_write: typeof write === "number" ? toEur(write) : toEur(write?.["5m"]),
    price_cache_write_1h: typeof write === "object" ? toEur(write?.["1h"]) : undefined,
    long_context_threshold: longIn?.when?.context?.gte ?? longOut?.when?.context?.gte,
    price_input_long: toEur(longIn?.price),
    price_output_long: toEur(longOut?.price),
    price_cache_read_long: toEur(longIn?.cache?.read),
    price_cache_write_long: typeof longWrite === "number" ? toEur(longWrite) : toEur(longWrite?.["5m"]),
    // Promotional fields that the sync must ignore in favor of standing rates.
    effective_price_input: 0.01,
    effective_price_output: 0.01,
  });
}

function feedFor(ids: string[], mutate?: Record<string, (row: NoirdocPriceRowType) => void>) {
  return {
    object: "list",
    data: ids.map((id) => {
      const row = rowFromToml(id, SHIPPED[id]!.toml.cost);
      mutate?.[id]?.(row);
      return row;
    }),
  };
}

async function inRoot(ids: string[], run: (modelsDir: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-noirdoc-"));
  const modelsDir = path.join(root, "providers", "noirdoc", "models");
  await mkdir(modelsDir, { recursive: true });
  try {
    await copyFile(path.join(SHIPPED_DIR, "..", "provider.toml"), path.join(modelsDir, "..", "provider.toml"));
    for (const id of ids) {
      const { text, toml } = SHIPPED[id]!;
      const modelPath = path.join(modelsDir, `${id}.toml`);
      await mkdir(path.dirname(modelPath), { recursive: true });
      await writeFile(modelPath, text);
      const base = toml.base_model as string | undefined;
      if (base === undefined) continue;
      const labPath = path.join(root, "models", `${base}.toml`);
      await mkdir(path.dirname(labPath), { recursive: true });
      await copyFile(path.join(LAB_DIR, `${base}.toml`), labPath);
    }
    await run(modelsDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function noirdocAt(modelsDir: string, source: () => unknown): SyncProvider<NoirdocPriceRowType> {
  return { ...noirdoc, modelsDir, async fetchModels() { return source(); } };
}

const read = (modelsDir: string, id: string) => readFile(path.join(modelsDir, `${id}.toml`), "utf8");

test("noirdoc is registered and runs with the aggregators group", () => {
  expect(providers.noirdoc).toBe(noirdoc);
  expect(groups.aggregators).toContain("noirdoc");
});

test("every shipped file is a fixed point of its standing EUR route", async () => {
  const ids = Object.keys(SHIPPED);
  expect(ids.length).toBe(48);
  await inRoot(ids, async (modelsDir) => {
    const provider = noirdocAt(modelsDir, () => feedFor(ids));
    for (const result of [await syncProvider(provider), await syncProvider(provider)]) {
      expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: ids.length, notices: [] });
    }
    for (const id of ids) {
      expect(await read(modelsDir, id)).toBe(SHIPPED[id]!.text);
    }
  });
});

test("updates prices cleanly while preserving v2 fields, freeform tools, cache TTLs, and headers", async () => {
  const ids = Object.keys(SHIPPED);
  await inRoot(ids, async (modelsDir) => {
    const updatedFeed = feedFor(ids, {
      "gpt-6.1-sol": (row) => {
        row.price_cache_write_long = 6.0;
      },
      "claude-sonnet-5-5": (row) => {
        row.price_input = 2.5;
        row.price_cache_write_1h = 5.0;
      },
    });
    const provider = noirdocAt(modelsDir, () => updatedFeed);
    const first = await syncProvider(provider);
    expect(first).toMatchObject({ created: 0, updated: 2, deleted: 0, unchanged: ids.length - 2, notices: [] });

    const gptText = await read(modelsDir, "gpt-6.1-sol");
    const gptDoc = Bun.TOML.parse(gptText) as Table;
    expect(gptText).toContain("# tools.freeform:");
    expect(gptDoc.base_model).toBe("openai/gpt-6.1-sol");
    expect(gptDoc.recommended_api).toBe("responses");
    expect(gptDoc.api?.responses?.capabilities?.tools?.freeform).toEqual(["text", "lark", "regex"]);
    expect(gptDoc.cost.text.input.overrides[0]).toMatchObject({
      when: { context: { gte: 272_000 } },
      cache: { read: eurToUsd(0.22), write: eurToUsd(6.0) },
    });

    const claudeDoc = Bun.TOML.parse(await read(modelsDir, "claude-sonnet-5-5")) as Table;
    expect(claudeDoc.recommended_api).toBe("messages");
    expect(claudeDoc.cost.text.input.price).toBe(eurToUsd(2.5));
    expect(claudeDoc.cost.text.input.cache.write).toEqual({
      "5m": eurToUsd(2.53),
      "1h": eurToUsd(5.0),
    });

    const second = await syncProvider(provider);
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: ids.length, notices: [] });
  });
});

test("selectPrimaryRoute picks cheapest standing 3*in + out score and breaks ties deterministically", () => {
  const expensive = NoirdocPriceRow.parse({
    public_id: "Qwen/Qwen3.8-27B",
    provider_slug: "expensive",
    endpoint_family: "chat",
    price_currency: "EUR",
    price_unit: "per1MTokens",
    price_input: 1.0,
    price_output: 1.0,
    effective_price_input: 0.01,
    effective_price_output: 0.01,
  });
  const tieZ = NoirdocPriceRow.parse({
    public_id: "Qwen/Qwen3.8-27B",
    provider_slug: "weber",
    endpoint_family: "chat",
    price_currency: "EUR",
    price_unit: "per1MTokens",
    price_input: 0.15,
    price_output: 0.65,
  });
  const tieA = NoirdocPriceRow.parse({
    public_id: "Qwen/Qwen3.8-27B",
    provider_slug: "aki-io",
    endpoint_family: "chat",
    price_currency: "EUR",
    price_unit: "per1MTokens",
    price_input: 0.15,
    price_output: 0.65,
  });
  expect(selectPrimaryRoute([expensive, tieZ, tieA]).provider_slug).toBe("aki-io");
});

test("skips excluded preset aliases, non-chat rows, and unauthored chat models, and deletes missing local models", async () => {
  const ids = Object.keys(SHIPPED);
  const removedId = "claude-haiku-4-5";
  const keptIds = ids.filter((id) => id !== removedId);
  expect(keptIds.length).toBe(ids.length - 1);
  await inRoot(ids, async (modelsDir) => {
    const feed = feedFor(keptIds);
    feed.data.push(
      rowFromToml("qwen/qwen3.8-27b-low", SHIPPED["Qwen/Qwen3.8-27B"]!.toml.cost),
      NoirdocPriceRow.parse({
        public_id: "unauthored-new-chat-model",
        provider_slug: "azure",
        endpoint_family: "chat",
        price_currency: "EUR",
        price_unit: "per1MTokens",
        price_input: 1.0,
        price_output: 2.0,
      }),
      NoirdocPriceRow.parse({
        public_id: "whisper",
        provider_slug: "openai",
        endpoint_family: "stt",
        price_currency: "EUR",
        price_unit: "perMinute",
        price_input: null,
        price_output: null,
      }),
    );

    const result = await syncProvider(noirdocAt(modelsDir, () => feed));
    expect(result.created).toBe(0);
    expect(result.updated).toBe(0);
    expect(result.deleted).toBe(1);
    expect(result.unchanged).toBe(keptIds.length);
    expect(result.files).toEqual([{ status: "deleted", path: path.join(modelsDir, `${removedId}.toml`) }]);
    expect(result.notices).toHaveLength(1);
    expect(result.notices[0]).toContain("unauthored-new-chat-model");
  });
});

test("parseNoirdocModels rejects undersized, non-EUR, duplicate, and case-colliding feeds", () => {
  const validRows = Object.keys(SHIPPED).map((id) => rowFromToml(id, SHIPPED[id]!.toml.cost));

  expect(() => parseNoirdocModels({ data: validRows.slice(0, 3) })).toThrow(/minimum 10/);
  expect(() =>
    parseNoirdocModels({
      data: [{ ...validRows[0]!, price_currency: "USD" }, ...validRows.slice(1)],
    }),
  ).toThrow(/expected EUR currency/);
  expect(() => parseNoirdocModels({ data: [validRows[0]!, validRows[0]!, ...validRows.slice(1)] })).toThrow(
    /duplicate route/,
  );
  expect(() =>
    parseNoirdocModels({
      data: [{ ...validRows[0]!, public_id: "qwen/qwen3.8-27b" }, ...validRows],
    }),
  ).toThrow(/case-insensitive/i);

  const cost = buildNoirdocCost(
    NoirdocPriceRow.parse({
      public_id: "test-model",
      provider_slug: "azure",
      endpoint_family: "chat",
      price_currency: "EUR",
      price_unit: "per1MTokens",
      price_input: 2.0,
      price_output: 10.0,
      long_context_threshold: 0,
      price_input_long: 4.0,
    }),
  );
  expect((cost as any).text.input.overrides).toBeUndefined();
});
