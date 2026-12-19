import { expect, test } from "bun:test";

import type { ExistingModel } from "../src/sync/index.js";
import { buildNotHolyModel, notholy, NotHolyResponse, type NotHolyModel } from "../src/sync/providers/notholy.js";

function notholyModel(overrides: Partial<NotHolyModel> = {}): NotHolyModel {
  return {
    id: "notholy-wraith",
    object: "model",
    created: 1794890670,
    status: "active",
    context_length: 1_048_576,
    max_output_tokens: 131_072,
    capabilities: { reasoning: true, reasoning_efforts: ["off", "low", "high", "max"], reasoning_default: "low" },
    pricing: { currency: "USD", unit: "1M tokens", input: 1.62, cached_input: 0.162, output: 3.24 },
    ...overrides,
  };
}

const authored = {
  base_model: "moonshotai/kimi-k3.1-pro",
  name: "NotHoly Wraith (Kimi K3.1 Pro Abliterated)",
  release_date: "2026-11-01",
  limit: { output: 131_072 },
  cost: { input: 1.8, output: 3.6, cache_read: 0.18 },
} as ExistingModel;
const existing = { ...authored, limit: { context: 1_048_576, output: 131_072 } } as ExistingModel;
const promo = [{ when: { date: { lt: "2027-01-01" } }, factor: 0.9 }];

test("keeps list prices while a date multiplier is in force", () => {
  const during = buildNotHolyModel(notholyModel(), authored, existing, promo, "2026-12-19");
  const after = buildNotHolyModel(
    notholyModel({ pricing: { currency: "USD", unit: "1M tokens", input: 1.8, cached_input: 0.18, output: 3.6 } }),
    authored,
    existing,
    promo,
    "2027-01-02",
  );

  expect(during.model.cost).toMatchObject({ input: 1.8, output: 3.6, cache_read: 0.18 });
  expect(after.model.cost).toMatchObject({ input: 1.8, output: 3.6, cache_read: 0.18 });
});

test("takes prices, efforts, default and release date from the feed and keeps authored fields", () => {
  const built = buildNotHolyModel(notholyModel(), authored, existing);

  expect(built.model).toMatchObject({
    name: authored.name,
    base_model: authored.base_model,
    cost: { input: 1.62, output: 3.24, cache_read: 0.162 },
    reasoning_options: [{ type: "effort", values: ["none", "low", "high", "max"] }],
    release_date: "2026-11-17",
  });
  expect(built.reasoningDefault).toBe("low");
});

test("writes only limits that differ from the lab", () => {
  const same = buildNotHolyModel(notholyModel(), { ...authored, limit: undefined } as ExistingModel, existing);
  const lower = buildNotHolyModel(notholyModel({ context_length: 262_144 }), authored, existing);

  expect(same.model.limit).toBeUndefined();
  expect(lower.model.limit).toEqual({ context: 262_144, output: 131_072 });
});

test("leaves an inherited release date alone and marks deprecated IDs", () => {
  const built = buildNotHolyModel(
    notholyModel({ status: "deprecated" }),
    { ...authored, release_date: undefined } as ExistingModel,
    existing,
  );

  expect(built.model.release_date).toBeUndefined();
  expect(built.model).toMatchObject({ status: "deprecated" });
});

test("skips IDs without a file and rejects duplicate IDs and truncated lists", () => {
  const none = { existing: () => undefined, authored: () => undefined };
  const raw = (id: string) => ({
    ...notholyModel({ id }),
    pricing: { currency: "USD", unit: "1M tokens", input: "1.62", output: "3.24" },
  });

  expect(notholy.translateModel(notholyModel(), none)).toBeUndefined();
  const list = (...ids: string[]) => ({ object: "list", data: ids.map(raw) });
  expect(NotHolyResponse.safeParse(list("a", "a", "b", "c")).success).toBe(false);
  expect(NotHolyResponse.safeParse(list("a", "b", "c")).success).toBe(false);
  expect(NotHolyResponse.safeParse(list("a", "b", "c", "d")).success).toBe(true);
});
