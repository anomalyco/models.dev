import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, syncProviderMatrix } from "../src/sync/index.js";
import { hips, hipsModelIDs, parseHipsModels } from "../src/sync/providers/hips.js";

function catalog(models: Array<Record<string, unknown>>) {
  // The rest of the catalog, as drafts, which the sync leaves alone.
  const filler = hipsModelIDs
    .filter((id) => !models.some((model) => model.id === id))
    .map((id) => ({ id, type: "language", status: "draft" }));
  const price = (kind: string, amount_micros: number) => ({ model: "qwen3.6-35b-a3b", kind, pool: "certified", plan: null, batch: false, scheduled: false, amount_micros });
  return {
    data: {
      models: [...models, ...filler],
      prices: [
        price("language_input", 49_000),
        price("language_input_cached", 4_900),
        price("language_output", 686_000),
        { ...price("language_output", 1), pool: "community" },
      ],
    },
  };
}

const model = {
  id: "qwen3.6-35b-a3b",
  type: "language",
  status: "live",
  modalities: { input: ["text", "image"] },
  limits: { context_tokens: 262_144, max_output_tokens: 32_768 },
  pools: [{ pool: "certified", supported_parameters: ["reasoning_effort", "tools"] }],
  tool_calls: { state: "validated" },
  reasoning_effort: "on_off",
};

const context = { existing: () => undefined, authored: () => undefined };

test("HIPS sync writes the Certified price and a documented toggle", () => {
  expect(syncProviderMatrix().include.some((provider) => provider.provider === "hips")).toBe(true);
  const result = hips.translateModel(parseHipsModels(catalog([model]))[0]!, context)!;
  expect(result.v2.cost).toEqual({ text: { input: { price: 0.049, cache: { read: 0.0049 } }, output: { price: 0.686 } } });
  expect(result.v2.capabilities).toMatchObject({ reasoning: { supported: true, toggle: true } });
  expect(result.header).toContain(`# Toggle: reasoning_effort = "none"`);
});

test("HIPS sync lists a model that is in no pool at its one price", () => {
  const frontier = {
    ...model,
    id: "claude-opus-5-5",
    pools: [{ pool: null, supported_parameters: ["response_format", "tools"] }],
    limits: { context_tokens: 1_000_000, max_output_tokens: 128_000 },
    reasoning_effort: "levels",
    reasoning_levels: ["low", "high"],
  };
  const price = (kind: string, amount_micros: number) =>
    ({ model: frontier.id, kind, pool: null as unknown as string, plan: null, batch: false, scheduled: false, amount_micros });
  const raw = catalog([frontier]);
  raw.data.prices.push(
    price("language_input", 5_600_000),
    price("language_input_cached", 280_000),
    price("language_input_cache_write", 7_000_000),
    price("language_output", 28_000_000),
  );
  const result = hips.translateModel(parseHipsModels(raw)[0]!, context)!;
  expect(result.v2.cost).toEqual({ text: { input: { price: 5.6, cache: { read: 0.28, write: 7 } }, output: { price: 28 } } });
  // A write price means marked caching; no reasoning field is stated for a model outside the pools.
  expect((result.v2.capabilities as Record<string, unknown>).cache)
    .toEqual({ explicit: { ttl: ["5m"], max_breakpoints: 4, targets: ["tools", "system", "messages"] } });
  expect(result.v2.api).toBeUndefined();
  expect(result.header).not.toContain("Certified");
});

test("HIPS sync claims a cache only where a cached token costs less than input", () => {
  const translate = (cached: number) => {
    const raw = catalog([{ ...model, id: "claude-sonnet-5-5", pools: [{ pool: null }], reasoning_effort: null }]);
    for (const [kind, amount_micros] of [["language_input", 2_800_000], ["language_input_cached", cached], ["language_output", 14_000_000]] as const) {
      raw.data.prices.push({ model: "claude-sonnet-5-5", kind, pool: null as unknown as string, plan: null, batch: false, scheduled: false, amount_micros });
    }
    return hips.translateModel(parseHipsModels(raw)[0]!, context)!.v2 as Record<string, any>;
  };
  expect(translate(140_000).capabilities.cache).toEqual({ implicit: true });
  expect(translate(140_000).cost.text.input).toEqual({ price: 2.8, cache: { read: 0.14 } });
  expect(translate(2_800_000).capabilities.cache).toBeUndefined();
  expect(translate(2_800_000).cost.text.input).toEqual({ price: 2.8 });
});

function media(id: string, type: string, task: string, prices: Array<Record<string, unknown>>, extra = {}) {
  const raw = catalog([{ id, type, status: "live", endpoints: [{ task }], prices, ...extra }]);
  return hips.translateModel(parseHipsModels(raw)[0]!, context)!;
}

const row = (unit: string, per: number, amount_micros: number, setting = {}) => ({ pool: null, unit, per, setting, amount_micros });

test("HIPS sync writes speech, transcription, embedding and image prices in their own units", () => {
  expect(media("kokoro-82m", "audio", "speech", [row("characters", 1000, 1386)]).v2).toMatchObject({
    v2_only: true,
    cost: { text: { input: { unit: "character", price: 1.386 } } },
    modalities: { output: ["audio/mpeg", "audio/wav", "audio/flac"] },
  });
  expect(media("whisper-large-v3", "audio", "transcription", [row("audio_second", 60, 630)]).v2.cost)
    .toEqual({ audio: { input: { unit: "minute", price: 0.00063 } } });
  expect(media("qwen3-embedding-8b", "specialist", "embedding", [row("token", 1_000_000, 14_000)]).v2.cost)
    .toEqual({ text: { input: { price: 0.014 } } });

  const image = media("seedream-5.0-pro", "image", "image_generation", [
    row("image", 1, 69_300, { resolution: "1K" }),
    row("image", 1, 69_300, { resolution: "1.5K" }),
    row("image", 1, 138_600, { resolution: "2K" }),
    row("input_image", 1, 4_620),
  ], { modalities: { input: ["text", "image"], output: ["image"] }, options: { resolution: { default: "1K" } } });
  expect(image.v2.cost).toEqual({
    image: {
      input: { unit: "image", price: 0.00462 },
      output: { unit: "image", price: 0.0693, overrides: [{ when: { resolution: { equals: "2K" } }, price: 0.1386 }] },
    },
  });
});

test("HIPS sync lists no text input for an image model that takes no prompt", () => {
  const prices = [row("image", 1, 56_000)];
  const extra = { modalities: { input: ["text", "image"], output: ["image"] } };
  expect(media("bria-erase", "image", "image_edit", prices, extra).v2.modalities).toMatchObject({
    input: ["image/png", "image/jpeg", "image/webp"],
  });
});

test("HIPS sync names a variant and reports a model with no lab file", () => {
  const uncensored = {
    ...model,
    id: "deepseek-v4.1-flash-1214-uncensored",
    limits: { context_tokens: 1_048_576, max_output_tokens: 393_216 },
  };
  const raw = catalog([uncensored]);
  for (const kind of ["language_input", "language_output"]) {
    raw.data.prices.push({ model: uncensored.id, kind, pool: "certified", plan: null, batch: false, scheduled: false, amount_micros: 315_000 });
  }
  expect(hips.translateModel(parseHipsModels(raw)[0]!, context)!.v2.name).toBe("DeepSeek V4.1 Flash 1214 Uncensored");

  const [unmapped] = parseHipsModels(catalog([{ ...model, id: "no-lab-file" }]));
  expect(hips.translateModel(unmapped!, context)).toBeUndefined();
  expect(hips.missingModelID(unmapped!)).toBe("no-lab-file");
});

test("HIPS sync writes a fine-tune no lab file describes in full, with no base model", () => {
  const tuned = { ...model, id: "qwen3.6-40b-uncensor" };
  const raw = catalog([tuned]);
  for (const kind of ["language_input", "language_output"]) {
    raw.data.prices.push({ model: tuned.id, kind, pool: "certified", plan: null, batch: false, scheduled: false, amount_micros: 196_000 });
  }
  const { v2 } = hips.translateModel(parseHipsModels(raw)[0]!, context)!;
  expect(v2.base_model).toBeUndefined();
  expect(v2).toMatchObject({
    name: "Qwen3.6 40B Uncensored Thinking",
    family: "qwen",
    open_weights: true,
    release_date: "2026-11-11",
    modalities: { input: ["text", "image/jpeg", "image/png", "image/gif", "image/webp"], output: ["text"] },
    capabilities: { tools: { supported: true }, reasoning: { supported: true, toggle: true }, temperature: true, top_p: true, top_k: true },
    limit: { context: 262_144, output: 32_768 },
  });
});

test("HIPS sync lists a preview model, skips a draft one and rejects a truncated catalog", () => {
  const [preview] = parseHipsModels(catalog([{ ...model, status: "preview" }]));
  expect(hips.translateModel(preview!, context)!.v2.base_model).toBe("alibaba/qwen3.6-35b-a3b");
  const [draft] = parseHipsModels(catalog([{ ...model, status: "draft" }]));
  expect(hips.translateModel(draft!, context)).toBeUndefined();
  expect(hips.missingModelID(draft!)).toBeUndefined();
  const { models, prices } = catalog([]).data;
  const without = (missing: number) => () => parseHipsModels({ data: { models: models.slice(missing), prices } });
  const allowed = Math.floor(hipsModelIDs.length / 10);
  expect(without(allowed)).not.toThrow();
  expect(without(allowed + 1)).toThrow("undersized");
});

test("HIPS sync drops an embedding model's context once the catalog stops stating it", () => {
  const embedding = { id: "qwen3-embedding-8b", type: "specialist", status: "live", endpoints: [{ task: "embedding" }], prices: [row("token", 1_000_000, 14_000)] };
  const previous = { limit: { context: 1_000 } };
  const translate = (limits: Record<string, number>) =>
    hips.translateModel(parseHipsModels(catalog([{ ...embedding, limits }]))[0]!, { ...context, v2: () => previous })!.v2 as Record<string, any>;
  expect(translate({ context_tokens: 2_000 }).limit.context).toBe(2_000);
  expect(translate({}).limit?.context).toBeUndefined();
});

test("HIPS sync leaves out modalities the lab names in another order", () => {
  const devstral = { ...model, id: "devstral-small-2-24b-instruct-2512", reasoning_effort: null };
  const raw = catalog([devstral]);
  for (const kind of ["language_input", "language_output"]) {
    raw.data.prices.push({ model: devstral.id, kind, pool: "certified", plan: null, batch: false, scheduled: false, amount_micros: 98_000 });
  }
  expect(hips.translateModel(parseHipsModels(raw)[0]!, context)!.v2.modalities).toBeUndefined();
});

test("HIPS sync keeps the lab's reasoning where the catalog names no control", () => {
  const raw = catalog([{ ...model, reasoning_effort: null }]);
  const result = hips.translateModel(parseHipsModels(raw)[0]!, context)!;
  expect((result.v2.capabilities as Record<string, unknown>).reasoning).toEqual({ supported: true });
  expect(result.header).toContain("# Reasoning: no caller control. HIPS's catalog lists no reasoning_effort");
});

test("HIPS sync says why an image model has no control and lists no reasoning on a transcription", () => {
  const image = media("nano-banana-2", "image", "image_generation", [row("image", 1, 46_900)],
    { modalities: { input: ["text", "image"], output: ["image"] } });
  expect((image.v2.capabilities as Record<string, unknown>).reasoning).toEqual({ supported: true });
  expect(image.header).toContain("# Reasoning: no caller control. HIPS's image routes refuse reasoning_effort");

  const transcription = media("nvidia-nemotron-3.5-transcribe-30b-a4b", "audio", "transcription", [row("audio_second", 60, 630)]);
  expect((transcription.v2.capabilities as Record<string, unknown>).reasoning).toEqual({ supported: false });
  expect(transcription.header).toContain("# Reasoning: none here.");
});

test("HIPS sync says why a transcription takes no text where its lab lists it", () => {
  const prices = [row("audio_second", 60, 630)];
  const voxtral = media("voxtral-mini-3b-2507", "audio", "transcription", prices);
  expect((voxtral.v2.modalities as Record<string, unknown>).input).not.toContain("text");
  expect(voxtral.header).toContain("# Input: audio alone. HIPS's transcription route refuses a prompt (400 unsupported_parameter)");
  expect(media("whisper-large-v3", "audio", "transcription", prices).header).not.toContain("# Input:");
});

test("HIPS sync offers no reasoning control the catalog does not list", () => {
  const silent = { ...model, id: "gemma-4-e4b-it-8b", reasoning_effort: null };
  const raw = catalog([silent]);
  for (const kind of ["language_input", "language_output"]) {
    raw.data.prices.push({ model: silent.id, kind, pool: "certified", plan: null, batch: false, scheduled: false, amount_micros: 32_340 });
  }
  const result = hips.translateModel(parseHipsModels(raw)[0]!, context)!;
  expect((result.v2.capabilities as Record<string, unknown>).reasoning).toEqual({ supported: true });
  expect(result.header).toContain("# Reasoning: no caller control. HIPS's catalog lists no reasoning_effort for this model.");
  expect(result.header).not.toContain("# Toggle:");
});

test("HIPS sync says why Muse Glimmer has no reasoning control", () => {
  const muse = { ...model, id: "muse-glimmer-30b", reasoning_effort: null };
  const raw = catalog([muse]);
  for (const kind of ["language_input", "language_output"]) {
    raw.data.prices.push({ model: muse.id, kind, pool: "certified", plan: null, batch: false, scheduled: false, amount_micros: 294_000 });
  }
  const result = hips.translateModel(parseHipsModels(raw)[0]!, context)!;
  expect((result.v2.capabilities as Record<string, unknown>).reasoning).toEqual({ supported: true });
  expect(result.header).toContain("# Reasoning: no caller control.");
});

test("HIPS sync keeps and reports the file of a listed model that lost a price row", async () => {
  const repository = path.join(import.meta.dirname, "..", "..", "..");
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-hips-"));
  const lab = path.join("models", "alibaba", "qwen3.6-35b-a3b.toml");
  const entry = path.join("providers", "hips", "models", "qwen3.6-35b-a3b.toml");
  for (const file of [lab, entry]) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await copyFile(path.join(repository, file), path.join(root, file));
  }
  const raw = catalog([model]);
  raw.data.prices = raw.data.prices.filter((price) => price.kind !== "language_output");

  const result = await syncProvider(
    { ...hips, modelsDir: path.join(root, path.dirname(entry)), fetchModels: async () => raw },
    { openIssues: false, dir: root },
  );

  expect(await readFile(path.join(root, entry), "utf8")).toBe(await readFile(path.join(repository, entry), "utf8"));
  expect(result.deleted).toBe(0);
  expect(JSON.stringify(result)).toContain("without a pool or price, so they were not synced: qwen3.6-35b-a3b");
});

test("HIPS sync keeps what a person added to a file and drops what the catalog stopped stating", async () => {
  const repository = path.join(import.meta.dirname, "..", "..", "..");
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-hips-"));
  const lab = path.join("models", "alibaba", "qwen3.6-35b-a3b.toml");
  const entry = path.join("providers", "hips", "models", "qwen3.6-35b-a3b.toml");
  for (const file of [lab, entry]) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await copyFile(path.join(repository, file), path.join(root, file));
  }
  // A hand-set status, flags, batch rate and note, beside a cache write price and a note the sync wrote before.
  await writeFile(path.join(root, entry), `# Sync: https://hips.com/api/models; old line.
# Reasoning: no caller control. An old line.
# system_updates = true: a person's source.
schema = 2
base_model = "alibaba/qwen3.6-35b-a3b"
status = "deprecated"

[capabilities]
tools = { supported = true, updates = ["add"] }
reasoning = { supported = true, toggle = true }
structured_output = true
cache = { explicit = { ttl = ["5m"] } }
system_updates = true
batch = true

[cost.text.input]
price = 9
cache = { read = 9, write = 9 }

[cost.text.output]
price = 9

[[cost.multipliers]]
when = { batch = { equals = true } }
factor = 0.5
`);

  await syncProvider(
    { ...hips, modelsDir: path.join(root, path.dirname(entry)), fetchModels: async () => catalog([model]) },
    { openIssues: false, dir: root },
  );

  const written = await readFile(path.join(root, entry), "utf8");
  const file = Bun.TOML.parse(written) as Record<string, any>;
  expect(file.status).toBe("deprecated");
  expect(file.capabilities.system_updates).toBe(true);
  expect(file.capabilities.tools).toEqual({ supported: true, updates: ["add"] });
  expect(file.capabilities.batch).toBe(true);
  expect(file.cost.multipliers).toEqual([{ when: { batch: { equals: true } }, factor: 0.5 }]);
  expect(file.capabilities.cache).toEqual({ implicit: true });
  expect(file.capabilities.structured_output).toBeUndefined();
  expect(file.cost.text.input).toEqual({ price: 0.049, cache: { read: 0.0049 } });
  expect(written).toContain("# system_updates = true: a person's source.");
  expect(written).not.toContain("old line");
  expect(written).not.toContain("no caller control");
});
