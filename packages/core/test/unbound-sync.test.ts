import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { syncProvider } from "../src/sync/index.js";
import { unbound } from "../src/sync/providers/unbound.js";

const chat = {
  id: "example-1", name: "Example 1", tools: false, streaming: true, reasoning: false,
  context_length: 131072, max_output_tokens: 8192, input_modalities: ["text"],
  pricing: { input: "1.030927836", output: "5.154639177", cached_input: "0.103092785" },
};
const feed = { schema: 1, currency: "USD", unit: "per_1m_tokens", data: [chat], retired: [] };

test("Unbound rejects incomplete feeds, duplicate IDs, ambiguous retirements and incorrect units", () => {
  for (const change of [
    { data: [] }, { data: [chat, chat] }, { retired: [chat.id] }, { currency: "EUR" },
    { unit: "per_token" }, { data: [{ ...chat, id: "../example" }] },
    { data: [{ ...chat, max_output_tokens: 999999 }] },
    { data: [{ ...chat, reasoning: true, effort: { levels: [] } }] },
    { data: [{ ...chat, reasoning: true, effort: { levels: ["unknown"] } }] },
    { data: [{ ...chat, reasoning: true, effort: { levels: ["low", "low"] } }] },
    { data: [{ ...chat, reasoning: true, effort: { levels: ["low"], default: "high" } }] },
    { data: [{ ...chat, reasoning: false, effort: { levels: ["low"] } }] },
    { data: [{ ...chat, pricing: { ...chat.pricing, input: "" } }] },
  ]) expect(() => unbound.parseModels({ ...feed, ...change })).toThrow();
});

test("Unbound creates v2 entries, updates retail rates and capabilities, and waits for confirmed retirements", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "unbound-test-"));
  const modelsDir = path.join(dir, unbound.modelsDir);
  const file = Bun.file(path.join(modelsDir, chat.id + ".toml"));
  const sync = (source: unknown) => syncProvider(
    { ...unbound, modelsDir, fetchModels: async () => source },
    { dir, openIssues: false },
  );
  try {
    await mkdir(modelsDir, { recursive: true });
    await Bun.write(path.join(modelsDir, "../provider.toml"), 'name = "Unbound AI"\nnpm = "@ai-sdk/openai-compatible"\n');
    await Bun.write(path.join(dir, "models/lab/example-1.toml"), `schema = 2
name = "Example 1"
description = "Test model"
release_date = "2026-01-01"
open_weights = false
[modalities]
input = ["text"]
output = ["text"]
[capabilities]
temperature = true
top_p = true
top_k = true
reasoning = { supported = false }
tools = { supported = true }
[limit]
context = 131072
output = 32768
`);
    expect((await sync(feed)).created).toBe(1);
    expect(Bun.TOML.parse(await file.text())).toMatchObject({
      schema: 2, v2_only: true, base_model: "lab/example-1",
      capabilities: { tools: { supported: false }, stream_usage: true },
      cost: { text: { input: { price: 1.030927836, cache: { read: 0.103092785 } }, output: { price: 5.154639177 } } },
    });
    const changed = { ...feed, data: [{ ...chat, tools: true, max_output_tokens: 4096,
      pricing: { input: "0.5", output: "1", cached_input: null } }] };
    expect((await sync(changed)).updated).toBe(1);
    expect(await file.text()).not.toContain("cache");
    expect(await file.text()).not.toContain("supported = false");
    expect(Bun.TOML.parse(await file.text())).toMatchObject({
      limit: { output: 4096 }, cost: { text: { input: { price: 0.5 }, output: { price: 1 } } },
    });
    expect((await sync(changed)).unchanged).toBe(1);
    const control = { ...chat, reasoning: null, effort: { levels: ["low", "high", "max"], default: "high" } };
    const expected = {
      supported: true, effort: ["low", "high", "max"], default: { type: "effort", value: "high" },
    };
    expect((await sync({ ...feed, data: [control] })).updated).toBe(1);
    expect(Bun.TOML.parse(await file.text())).toMatchObject({ capabilities: { reasoning: expected } });
    const revised = { ...control, effort: { levels: ["medium", "high"] } };
    expect((await sync({ ...feed, data: [revised] })).updated).toBe(1);
    expect(Bun.TOML.parse(await file.text())).toMatchObject({
      capabilities: { reasoning: { supported: true, effort: ["medium", "high"] } },
    });
    expect(await file.text()).not.toContain("default =");
    expect((await sync({ ...feed, data: [revised] })).unchanged).toBe(1);
    const withoutEffort = { ...feed, data: [{ ...chat, reasoning: true }] };
    expect((await sync(withoutEffort)).unchanged).toBe(1);
    expect((await sync({ ...feed, data: [{ ...chat, id: "other" }], retired: [chat.id] })).deleted).toBe(1);
    expect((await sync(withoutEffort)).created).toBe(0);
    expect((await sync({ ...feed, data: [control] })).created).toBe(1);
    expect(Bun.TOML.parse(await file.text())).toMatchObject({ capabilities: { reasoning: expected } });
    const unavailable = { ...feed, data: [{ ...chat, id: "unknown-fine-tune" }] };
    expect((await sync(unavailable)).deleted).toBe(0);
    expect(existsSync(path.join(modelsDir, chat.id + ".toml"))).toBe(true);
    expect((await sync({ ...unavailable, retired: [chat.id] })).deleted).toBe(1);
    expect(existsSync(path.join(modelsDir, chat.id + ".toml"))).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
