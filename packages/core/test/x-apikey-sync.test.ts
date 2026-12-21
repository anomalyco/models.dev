import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { generate } from "../src/generate.js";
import { syncProvider, syncProviderMatrix } from "../src/sync/index.js";
import { xapikey } from "../src/sync/providers/x-apikey.js";

/** One `/api/pricing` row, in the feed's own shape. */
function row(overrides: Record<string, unknown> = {}) {
  return {
    model_name: "deepseek-v4.1-flash-1017",
    supported_endpoint_types: ["openai", "anthropic", "openai-response"],
    input_usd_per_million: 0.03,
    output_usd_per_million: 0.12,
    cache_read_usd_per_million: 0.0006,
    image_usd_per_call: null,
    context_length: 1_048_576,
    ...overrides,
  };
}

/** An existing provider file, as the runner would hand it to the module. */
const existingFile = (toml: Record<string, unknown>) => ({
  existing: () => toml as never,
  authored: () => undefined,
  v2: () => toml,
});

test("X-APIKEY is registered for scheduled sync and reads its feed without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === xapikey.id)).toBe(true);
  let request: Request | undefined;
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    return Response.json({ success: true, data: [row()] });
  }) as unknown as typeof fetch;
  try {
    const raw = await xapikey.fetchModels();
    expect((raw as { data: unknown[] }).data).toHaveLength(1);
    expect(request!.url).toBe("https://x-apikey.com/api/pricing");
    expect(request!.headers.get("authorization")).toBeNull();
  } finally {
    globalThis.fetch = original;
  }

  globalThis.fetch = (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch;
  try {
    await expect(xapikey.fetchModels()).rejects.toThrow("503");
  } finally {
    globalThis.fetch = original;
  }
});

test("an unparseable or empty feed fails before any file is touched", () => {
  // A malformed row under deleteMissing would look retired and lose its file, so the run fails instead.
  expect(() => xapikey.parseModels({ data: [row({ supported_endpoint_types: undefined })] })).toThrow(
    "does not match the feed schema",
  );
  expect(() => xapikey.parseModels({ data: [row({ input_usd_per_million: "0.03" })] })).toThrow(
    "does not match the feed schema",
  );
  expect(() => xapikey.parseModels({ data: [] })).toThrow();
  expect(() => xapikey.parseModels({})).toThrow();

  // Explicit null on an unrouted draft entry still parses safely while missing the key fails closed.
  const draft = xapikey.parseModels({
    data: [row({ model_name: "hailuo-h3-2k", supported_endpoint_types: null })],
  })[0]!;
  expect(draft.supported_endpoint_types).toBeNull();
  expect(xapikey.translateModel(draft as never, { existing: () => undefined, authored: () => undefined } as never)).toBeUndefined();
});

test("a truncated feed fails before deleting curated files", () => {
  expect(() => xapikey.parseModels({ data: [row()] }, 24)).toThrow("refusing to treat a truncated feed");
  expect(() =>
    xapikey.parseModels(
      { data: Array.from({ length: 18 }, (_, index) => row({ model_name: `model-${index}` })) },
      24,
    ),
  ).not.toThrow();
});

test("the feed decides price, routes and context; hand-authored data survives", () => {
  const previous = {
    schema: 2,
    base_model: "deepseek/deepseek-v4.1-flash-1017",
    cost: {
      text: {
        input: { price: 9, cache: { read: 9, write: 3 } },
        output: { price: 9, reasoning: 4 },
        multipliers: [{ context: 200_000, price: 2 }],
      },
      web_search: 0.01,
    },
    limit: { context: 1, output: 384_000 },
    api: { messages: { base_url: "https://example.test", sdk: { aisdk: "old" } } },
  };
  const translated = xapikey.translateModel(
    { id: "deepseek-v4.1-flash-1017", ...xapikey.parseModels({ data: [row()] })[0] } as never,
    existingFile(previous) as never,
  )!;
  const v2 = translated.v2 as Record<string, any>;

  // Feed-owned prices are replaced; multipliers, reasoning and cache write are hand-authored.
  expect(v2.cost.text.input).toEqual({ price: 0.03, cache: { read: 0.0006, write: 3 } });
  expect(v2.cost.text.output).toEqual({ price: 0.12, reasoning: 4 });
  expect(v2.cost.text.multipliers).toEqual([{ context: 200_000, price: 2 }]);
  expect(v2.cost.web_search).toBe(0.01);

  // The host context window is published because it differs from the lab's 1_000_000.
  expect(v2.limit).toMatchObject({ context: 1_048_576, output: 384_000 });

  // SDK pointers are the sync's; authored per-route values stay.
  expect(v2.api.messages.base_url).toBe("https://example.test");
  expect(v2.api.messages.sdk.opencodeai).toBe("@opencode/ai/providers/anthropic-compatible");
  expect(Object.keys(v2.api).sort()).toEqual(["chat-completions", "messages", "responses"]);
  expect(v2.header).toBeUndefined();
  expect(translated.header).toContain("https://x-apikey.com/api/pricing");
});

test("a context override the feed stops stating is removed, keeping authored limit keys", () => {
  const previous = {
    base_model: "openai/gpt-6.3-astra",
    limit: { context: 1_048_576, output: 384_000 },
  };
  // Feed states the lab's own 1_050_000 window: the host override is dropped.
  const same = xapikey.translateModel(
    {
      id: "gpt-6.3-astra",
      ...xapikey.parseModels({
        data: [row({ model_name: "gpt-6.3-astra", context_length: 1_050_000 })],
      })[0],
    } as never,
    {
      existing: () => previous as never,
      authored: () => undefined,
      v2: () => previous as never,
      catalogRoot: path.join(import.meta.dirname, "../../.."),
    } as never,
  )!;
  expect((same.v2 as Record<string, any>).limit).toEqual({ output: 384_000 });

  // Feed omits context_length: the host override is dropped too.
  const absent = xapikey.translateModel(
    {
      id: "gpt-6.3-astra",
      ...xapikey.parseModels({
        data: [row({ model_name: "gpt-6.3-astra", context_length: null })],
      })[0],
    } as never,
    {
      existing: () => previous as never,
      authored: () => undefined,
      v2: () => previous as never,
      catalogRoot: path.join(import.meta.dirname, "../../.."),
    } as never,
  )!;
  expect((absent.v2 as Record<string, any>).limit).toEqual({ output: 384_000 });
});

test("a host context below the lab output cap authors a clamped output limit", () => {
  const context = {
    existing: () => ({ base_model: "openai/gpt-6.3-astra" }) as never,
    authored: () => undefined,
    v2: () => ({ base_model: "openai/gpt-6.3-astra" }) as never,
    catalogRoot: path.join(import.meta.dirname, "../../.."),
  } as never;
  const inherited = xapikey.translateModel(
    {
      id: "gpt-6.3-astra",
      ...xapikey.parseModels({
        data: [row({ model_name: "gpt-6.3-astra", context_length: 64_000 })],
      })[0],
    } as never,
    context,
  )!;
  expect((inherited.v2 as Record<string, any>).limit).toEqual({ context: 64_000, input: 64_000, output: 64_000 });

  const previous = {
    base_model: "openai/gpt-6.3-astra",
    limit: { output: 384_000 },
  };
  const authored = xapikey.translateModel(
    {
      id: "gpt-6.3-astra",
      ...xapikey.parseModels({
        data: [row({ model_name: "gpt-6.3-astra", context_length: 64_000 })],
      })[0],
    } as never,
    { ...(existingFile(previous) as Record<string, unknown>), catalogRoot: path.join(import.meta.dirname, "../../..") } as never,
  )!;
  expect((authored.v2 as Record<string, any>).limit).toEqual({ context: 64_000, input: 64_000, output: 64_000 });
});

test("an input price the feed stops stating drops the input section instead of leaving it price-less", () => {
  const previous = {
    base_model: "openai/gpt-6.3-astra",
    cost: { text: { input: { price: 0.8, cache: { read: 0.04 } }, output: { price: 4 } } },
  };
  const translated = xapikey.translateModel(
    {
      id: "gpt-6.3-astra",
      ...xapikey.parseModels({
        data: [row({ model_name: "gpt-6.3-astra", input_usd_per_million: null })],
      })[0],
    } as never,
    existingFile(previous) as never,
  )!;
  const cost = (translated.v2 as Record<string, any>).cost;
  // InputCostV2 requires `price`, so a price-less input section would abort the run; it is dropped.
  expect(cost.text.input).toBeUndefined();
  expect(cost.text.output).toEqual({ price: 0.12 });
});

test("a stated zero cache read is published instead of dropped", () => {
  const previous = {
    base_model: "openai/gpt-6.3-astra",
    cost: { text: { input: { price: 0.8, cache: { read: 0.04 } }, output: { price: 4 } } },
  };
  const translated = xapikey.translateModel(
    {
      id: "gpt-6.3-astra",
      ...xapikey.parseModels({
        data: [row({ model_name: "gpt-6.3-astra", cache_read_usd_per_million: 0 })],
      })[0],
    } as never,
    existingFile(previous) as never,
  )!;
  expect((translated.v2 as Record<string, any>).cost.text.input.cache).toEqual({ read: 0 });
});

test("a price the feed stops stating is removed instead of left behind", () => {
  const previous = {
    base_model: "openai/gpt-6.3-astra",
    cost: { text: { input: { price: 0.8, cache: { read: 0.04 } }, output: { price: 4 } } },
  };
  const translated = xapikey.translateModel(
    {
      id: "gpt-6.3-astra",
      ...xapikey.parseModels({
        data: [
          row({
            model_name: "gpt-6.3-astra",
            supported_endpoint_types: ["openai", "anthropic", "openai-response"],
            input_usd_per_million: 0.7,
            output_usd_per_million: 3.5,
            cache_read_usd_per_million: null,
            context_length: 1_000_000,
          }),
        ],
      })[0],
    } as never,
    existingFile(previous) as never,
  )!;
  const v2 = translated.v2 as Record<string, any>;
  expect(v2.cost.text.input).toEqual({ price: 0.7 });
  expect(v2.cost.text.output).toEqual({ price: 3.5 });
});

test("a per-image price replaces the token tree, and a returned token price replaces it back", () => {
  const base = { base_model: "openai/gpt-image-2.6-flare" };
  const image = xapikey.translateModel(
    {
      id: "gpt-2.6-flare",
      ...xapikey.parseModels({
        data: [row({ model_name: "gpt-2.6-flare", supported_endpoint_types: ["image-generation"], image_usd_per_call: 0.0038 })],
      })[0],
    } as never,
    existingFile({ ...base, cost: { text: { input: { price: 1 } } } }) as never,
  )!;
  expect((image.v2 as Record<string, any>).cost).toEqual({ image: { output: { unit: "image", price: 0.0038 } } });

  const back = xapikey.translateModel(
    {
      id: "gpt-2.6-flare",
      ...xapikey.parseModels({
        data: [row({ model_name: "gpt-2.6-flare", supported_endpoint_types: ["image-generation"], image_usd_per_call: null })],
      })[0],
    } as never,
    existingFile({ ...base, cost: { image: { output: { unit: "image", price: 0.0038 } } } }) as never,
  )!;
  // A feed that goes back to per-token billing replaces the image section instead of keeping both.
  expect((back.v2 as Record<string, any>).cost).toEqual({
    text: { input: { price: 0.03, cache: { read: 0.0006 } }, output: { price: 0.12 } },
  });
});

test("an existing file without base_model is a hard error, and an unknown ID is skipped", () => {
  const source = { id: "uncensored-repackaging", ...xapikey.parseModels({ data: [row()] })[0] } as never;
  expect(() => xapikey.translateModel(source, existingFile({ name: "standalone" }) as never)).toThrow(
    "has an existing file with no base_model",
  );
  // A model with no local file is reported as missing, never created blind.
  expect(xapikey.translateModel(source, { existing: () => undefined, authored: () => undefined } as never)).toBe(
    undefined,
  );
  expect(xapikey.skipCreates).toBe(true);
  expect(xapikey.deleteMissing).toBe(true);
});

test("a scheduled run is idempotent and retires a model the feed drops", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-xapikey-sync-"));
  const modelsDir = path.join(root, "providers/x-apikey/models");
  await mkdir(modelsDir, { recursive: true });
  await mkdir(path.join(root, "models/deepseek"), { recursive: true });
  await mkdir(path.join(root, "models/openai"), { recursive: true });
  await copyFile(
    path.join(import.meta.dirname, "../../../models/deepseek/deepseek-v4.1-flash-1017.toml"),
    path.join(root, "models/deepseek/deepseek-v4.1-flash-1017.toml"),
  );
  await copyFile(
    path.join(import.meta.dirname, "../../../models/openai/gpt-6.3-astra.toml"),
    path.join(root, "models/openai/gpt-6.3-astra.toml"),
  );
  await copyFile(
    path.join(import.meta.dirname, "../../../providers/x-apikey/provider.toml"),
    path.join(root, "providers/x-apikey/provider.toml"),
  );
  await writeFile(
    path.join(modelsDir, "deepseek-v4.1-flash-1017.toml"),
    [
      "schema = 2",
      'base_model = "deepseek/deepseek-v4.1-flash-1017"',
      "",
      "[capabilities]",
      'reasoning = { supported = true, toggle = true, effort = ["low", "high", "max"] }',
      "",
      "[api.chat-completions]",
      "",
    ].join("\n"),
  );

  let data: unknown[] = [
    row(),
    row({
      model_name: "gpt-6.3-astra",
      supported_endpoint_types: ["openai", "anthropic", "openai-response"],
      input_usd_per_million: 0.8,
      output_usd_per_million: 4,
      cache_read_usd_per_million: 0.04,
      context_length: 1_000_000,
    }),
  ];
  const provider = { ...xapikey, modelsDir, fetchModels: async () => ({ data }) };
  const flashFile = Bun.file(path.join(modelsDir, "deepseek-v4.1-flash-1017.toml"));
  try {
    const first = await syncProvider(provider, { dir: root, openIssues: false } as never);
    // skipCreates: the GPT file does not exist and is reported, not written.
    expect(first).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    const updated = Bun.TOML.parse(await flashFile.text()) as Record<string, any>;
    expect(updated.capabilities.reasoning).toEqual({ supported: true, toggle: true, effort: ["low", "high", "max"] });
    expect(updated.cost.text.input).toEqual({ price: 0.03, cache: { read: 0.0006 } });
    expect(updated.limit.context).toBe(1_048_576);
    // The lab's own 384_000 output cap is inherited, never restated here.
    expect(updated.limit.output).toBeUndefined();

    const second = await syncProvider(provider, { dir: root, openIssues: false } as never);
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0 });

    const generated = (await generate(path.join(root, "providers")) as Record<string, any>)["x-apikey"];
    expect(generated.models["deepseek-v4.1-flash-1017"].cost).toEqual({
      input: 0.03,
      output: 0.12,
      cache_read: 0.0006,
    });

    // A feed that drops the model deletes its file; the standalone-free catalog stays clean.
    data = [row({ model_name: "gpt-6.3-astra", supported_endpoint_types: ["openai"] })];
    const third = await syncProvider(provider, { dir: root, openIssues: false } as never);
    expect(third).toMatchObject({ deleted: 1 });
    expect(await flashFile.exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
