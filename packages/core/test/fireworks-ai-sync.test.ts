import { expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, type ExistingModel } from "../src/sync/index.js";
import * as missingIssues from "../src/sync/missing-issues.js";
import {
  buildFireworksModel,
  chatApis,
  expandFireworksModels,
  fetchFireworksInventory,
  fetchFireworksModels,
  type FireworksInventoryModel,
  FireworksInventoryResponse,
  FireworksResponse,
  fireworksAi,
  mergeFireworksModels,
  withHandAddedKinds,
  type FireworksCatalogModel,
  type FireworksModel,
} from "../src/sync/providers/fireworks-ai.js";

test("fetches the Fireworks serverless catalog with bearer auth", async () => {
  let request: Request | undefined;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    request = input instanceof Request
      ? new Request(input, init)
      : new Request(input.toString(), init);
    return Response.json({ object: "list", data: [fireworksModel()] });
  }) as unknown as typeof fetch;

  await fetchFireworksModels("test-key", fetcher);

  expect(request?.url).toBe("https://api.fireworks.ai/v1/serverless/models");
  expect(request?.headers.get("authorization")).toBe("Bearer test-key");
});

test("ignores FireRouter auto without accepting incomplete model rows", async () => {
  const router = {
    id: "firerouter/auto",
    object: "model",
    kind: "router",
    display_name: "FireRouter Auto",
    pricing_mode: "auto",
    usage_identifier: "auto",
    created: 1790634780,
  };
  const fetcher = (async () => Response.json({
    object: "list",
    data: [fireworksModel(), router],
  })) as unknown as typeof fetch;

  expect((await fetchFireworksModels("test-key", fetcher)).data.map((model) => model.id))
    .toEqual(["accounts/fireworks/models/example"]);

  expect(() => mergeFireworksModels(
    FireworksResponse.parse({ object: "list", data: [router] }).data,
    [inventoryModel()],
  )).toThrow("empty serverless source");

  const malformed = (async () => Response.json({
    object: "list",
    data: [fireworksModel(), { ...router, kind: "model" }],
  })) as unknown as typeof fetch;
  expect(fetchFireworksModels("test-key", malformed)).rejects.toThrow();
});

test("parses the Fireworks serverless model list", () => {
  const parsed = FireworksResponse.parse({
    object: "list",
    data: [fireworksModel()],
  });

  expect(parsed.data[0]).toMatchObject({
    id: "accounts/fireworks/models/example",
    serverless_mode: "standard",
    context_length: 1_048_576,
    input_modalities: ["text", "image"],
  });
});

test("fetches Fireworks serverless inventory with the documented filter", async () => {
  let request: Request | undefined;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    request = input instanceof Request
      ? new Request(input, init)
      : new Request(input.toString(), init);
    return Response.json({ models: [inventoryModel()] });
  }) as unknown as typeof fetch;

  await fetchFireworksInventory("test-key", fetcher);

  expect(request?.url).toStartWith("https://api.fireworks.ai/v1/accounts/fireworks/models?");
  expect(new URL(request!.url).searchParams.get("filter")).toBe("supports_serverless=true");
  expect(new URL(request!.url).searchParams.get("pageSize")).toBe("200");
  expect(request?.headers.get("authorization")).toBe("Bearer test-key");
});

test("fetches every Fireworks serverless inventory page", async () => {
  const requests: Request[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request
      ? new Request(input, init)
      : new Request(input.toString(), init);
    requests.push(request);
    return Response.json(
      request.url.includes("pageToken=next")
        ? { models: [inventoryModel({ name: "accounts/fireworks/models/two" })] }
        : {
          models: [inventoryModel({ name: "accounts/fireworks/models/one" })],
          nextPageToken: "next",
        },
    );
  }) as unknown as typeof fetch;

  const models = await fetchFireworksInventory("test-key", fetcher);

  expect(models.map((model) => model.name)).toEqual([
    "accounts/fireworks/models/one",
    "accounts/fireworks/models/two",
  ]);
  expect(new URL(requests[1]!.url).searchParams.get("pageToken")).toBe("next");
});

test("accepts unset Fireworks deprecation dates", () => {
  expect(FireworksInventoryResponse.parse({
    models: [{ ...inventoryModel(), deprecationDate: null }],
  }).models[0]?.deprecationDate).toBeNull();
});

test("unions pricing IDs with generation models from serverless inventory", () => {
  const models = mergeFireworksModels(
    [fireworksModel()],
    [
      inventoryModel({ name: "accounts/fireworks/models/example" }),
      inventoryModel({ name: "accounts/fireworks/models/inventory-only" }),
      inventoryModel({ name: "accounts/fireworks/models/embedding", kind: "EMBEDDING_MODEL" }),
      inventoryModel({ name: "accounts/fireworks/models/on-demand", supportsServerless: false }),
    ],
  );

  expect(models.map((model) => model.catalogId)).toEqual([
    "accounts/fireworks/models/example",
    "accounts/fireworks/models/inventory-only",
  ]);
  expect(models[1]).toEqual({
    catalogId: "accounts/fireworks/models/inventory-only",
    inventoryOnly: true,
  });
});

test("keeps priced serverless generation models even when they are not HF base models", () => {
  const priced = fireworksModel({ id: "accounts/fireworks/models/flumina" });
  const inventory = inventoryModel({ name: priced.id, kind: "FLUMINA_BASE_MODEL" });

  expect(mergeFireworksModels([priced], [inventory]).map((model) => model.catalogId))
    .toEqual([priced.id]);
});

test("does not report retired pricing rows or their aliases as missing models", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fireworks-sync-"));
  const modelsDir = path.join(dir, "providers/fireworks-ai/models");
  await mkdir(modelsDir, { recursive: true });
  const issues = spyOn(missingIssues, "openMissingModelIssues").mockResolvedValue([]);
  const provider = {
    ...fireworksAi,
    modelsDir,
    async fetchModels() {
      return {
        serverless: {
          object: "list" as const,
          data: [
            fireworksModel({
              id: "accounts/fireworks/models/retired",
              aliases: ["accounts/fireworks/routers/retired-latest"],
            }),
            fireworksModel({ id: "accounts/fireworks/models/new" }),
          ],
        },
        inventory: [
          inventoryModel({ name: "accounts/fireworks/models/retired", supportsServerless: false }),
          inventoryModel({ name: "accounts/fireworks/models/new" }),
        ],
      };
    },
  };

  try {
    await syncProvider(provider, { openIssues: true });
    expect(issues).toHaveBeenCalledTimes(1);
    // Documented routes without a file are reported too; this test is about the retired rows.
    expect(issues.mock.calls[0]?.[1]?.filter((id) => /\/(retired|new)(-latest)?$/.test(id)))
      .toEqual(["accounts/fireworks/models/new"]);
  } finally {
    issues.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

test("keeps models past their deprecation date as deprecated, fast routes included, while Fireworks lists them", () => {
  const retired = {
    ...inventoryModel({ name: "accounts/fireworks/models/retired" }),
    deprecationDate: { year: 2026, month: 9, day: 25 },
  };
  const live = inventoryModel({ name: "accounts/fireworks/models/live" });
  const pricing = [
    fireworksModel({ id: retired.name }),
    fireworksModel({
      id: retired.name,
      serverless_mode: "fast",
      usage_identifier: "accounts/fireworks/routers/retired-fast",
    }),
    fireworksModel({ id: live.name }),
  ];

  const models = mergeFireworksModels(pricing, [retired, live]);
  expect(models.map((model) => [model.catalogId, model.deprecated])).toEqual([
    [retired.name, true],
    ["accounts/fireworks/routers/retired-fast", true],
    [live.name, undefined],
  ]);
  expect(fireworksAi.translateModel(models[0]!, {
    existing: () => existingModel(),
    authored: () => existingModel(),
  })?.model?.status).toBe("deprecated");
});

test("removes a model past its deprecation date once Fireworks no longer lists it as serverless", () => {
  const live = inventoryModel({ name: "accounts/fireworks/models/live" });
  const pricing = [
    fireworksModel({ id: "accounts/fireworks/models/retired" }),
    fireworksModel({ id: live.name }),
  ];
  const delisted = {
    ...inventoryModel({ name: "accounts/fireworks/models/retired", supportsServerless: false }),
    deprecationDate: { year: 2026, month: 9, day: 25 },
  };

  expect(mergeFireworksModels(pricing, [delisted, live]).map((model) => model.catalogId)).toEqual([live.name]);
  expect(mergeFireworksModels(pricing, [live]).map((model) => model.catalogId)).toEqual([live.name]);
});

test("keeps GLM 5.2 deprecated from its documented retirement while Fireworks still flags it as serverless", () => {
  const retired = inventoryModel({ name: "accounts/fireworks/models/glm-5p2" });
  const live = inventoryModel({ name: "accounts/fireworks/models/glm-5p3" });
  const pricing = [fireworksModel({ id: retired.name }), fireworksModel({ id: live.name })];

  expect(mergeFireworksModels(pricing, [retired, live]).map((model) => [model.catalogId, model.deprecated]))
    .toEqual([[retired.name, true], [live.name, undefined]]);
});

test("ignores the stale List Models deprecation date of Nemotron models whose deprecation Fireworks withdrew", () => {
  const ultra = {
    ...inventoryModel({ name: "accounts/fireworks/models/nemotron-3-ultra-nvfp4" }),
    deprecationDate: { year: 2026, month: 11, day: 7 },
  };
  const retiring = {
    ...inventoryModel({ name: "accounts/fireworks/models/retiring" }),
    deprecationDate: { year: 2026, month: 11, day: 7 },
  };
  const lightning = {
    ...inventoryModel({ name: "accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b" }),
    deprecationDate: { year: 2026, month: 11, day: 7 },
  };
  const models = mergeFireworksModels(
    [
      fireworksModel({ id: ultra.name }),
      fireworksModel({
        id: ultra.name,
        serverless_mode: "spot",
        service_tier: "spot",
        usage_identifier: "accounts/fireworks/routers/nemotron-3-ultra-nvfp4-spot",
      }),
      fireworksModel({ id: retiring.name }),
    ],
    [ultra, retiring, lightning],
  );

  expect(models.map((model) => [model.catalogId, model.deprecated])).toEqual([
    [ultra.name, undefined],
    ["accounts/fireworks/routers/nemotron-3-ultra-nvfp4-spot", undefined],
    [retiring.name, true],
    [lightning.name, undefined],
  ]);
  expect(buildFireworksModel(models[0] as FireworksCatalogModel, {
    ...existingModel(),
    status: "deprecated",
  }).status).toBeUndefined();

  const redeprecated = { ...ultra, deprecationDate: { year: 2027, month: 2, day: 1 } };
  expect(mergeFireworksModels([fireworksModel({ id: ultra.name })], [redeprecated])
    .map((model) => [model.catalogId, model.deprecated])).toEqual([[ultra.name, true]]);
});

test("refuses destructive sync when either Fireworks source is empty", () => {
  expect(() => mergeFireworksModels([], [inventoryModel()])).toThrow("empty serverless source");
  expect(() => mergeFireworksModels([fireworksModel()], [])).toThrow("empty serverless source");
  expect(() => mergeFireworksModels([fireworksModel()], [
    inventoryModel({ supportsServerless: false }),
  ])).toThrow("empty active serverless inventory");
  expect(() => mergeFireworksModels([fireworksModel({ output_modalities: ["embeddings"] })], [
    inventoryModel({ kind: "EMBEDDING_MODEL" }),
  ])).toThrow("empty active serverless inventory");
});

test("keeps hand-authored embedding files, including legacy models absent from both sources", () => {
  const embedding = "accounts/fireworks/models/embed";
  const sources = fireworksAi.parseModels({
    serverless: {
      object: "list",
      data: [fireworksModel(), fireworksModel({ id: embedding, output_modalities: ["embeddings"] })],
    },
    inventory: [inventoryModel(), inventoryModel({ name: embedding, kind: "EMBEDDING_MODEL" })],
  });
  const v2 = { schema: 2, v2_only: true, base_model: "baai/bge-small-en-v1.5" };

  for (const id of [embedding, "BAAI/bge-small-en-v1.5"]) {
    const model = sources.find((source) => source.catalogId === id)!;
    const context = { existing: () => undefined, authored: () => undefined };
    expect(fireworksAi.translateModel(model, { ...context, v2: () => v2 })).toEqual({ id, v2 });
    expect(fireworksAi.translateModel(model, { ...context, v2: () => undefined })).toBeUndefined();
  }
});

test("preserves inventory-only models while enabling deletion for models absent from both sources", () => {
  const authored = {
    base_model: "example/example",
    cost: { input: 1, output: 2 },
  };
  const translated = fireworksAi.translateModel({
    catalogId: "accounts/fireworks/models/example",
    inventoryOnly: true,
  }, {
    existing: () => existingModel(),
    authored: () => authored,
  });

  expect(fireworksAi.deleteMissing).toBe(true);
  expect(translated?.model).toEqual(authored);
});

test("expands usage identifiers and aliases and attaches flag-only modes", () => {
  const models = expandFireworksModels([
    fireworksModel({ aliases: ["accounts/fireworks/routers/example-latest"] }),
    fireworksModel({
      serverless_mode: "fast",
      usage_identifier: "accounts/fireworks/routers/example-fast",
      aliases: ["accounts/fireworks/routers/example-fast-latest"],
    }),
    fireworksModel({ serverless_mode: "priority", service_tier: "priority" }),
  ]);

  expect(models.map((model) => model.catalogId)).toEqual([
    "accounts/fireworks/models/example",
    "accounts/fireworks/routers/example-latest",
    "accounts/fireworks/routers/example-fast",
    "accounts/fireworks/routers/example-fast-latest",
  ]);
  expect(models[0]?.flagModes).toHaveLength(1);
  expect(models[0]?.flagModes[0]).toMatchObject({
    serverless_mode: "priority",
    service_tier: "priority",
  });
  expect(models[1]?.flagModes).toHaveLength(1);
});

test("keeps a Spot route with a service tier on its own ID, not as a mode of the base model", () => {
  const models = expandFireworksModels([
    fireworksModel(),
    fireworksModel({
      serverless_mode: "spot",
      service_tier: "spot",
      usage_identifier: "accounts/fireworks/routers/example-spot",
    }),
  ]);

  expect(models.map((model) => model.catalogId)).toEqual([
    "accounts/fireworks/models/example",
    "accounts/fireworks/routers/example-spot",
  ]);
  expect(models[0]?.flagModes).toEqual([]);
  expect(buildFireworksModel(models[1]!, existingModel()).provider).toBeUndefined();
});

test("attaches a routed ID's Priority row as its mode", () => {
  const usage = "accounts/fireworks/routers/example-us";
  const models = expandFireworksModels([
    fireworksModel(),
    fireworksModel({ serverless_mode: "priority", service_tier: "priority", usage_identifier: usage }),
    fireworksModel({ usage_identifier: usage }),
  ]);

  expect(models.map((model) => model.catalogId)).toEqual(["accounts/fireworks/models/example", usage]);
  expect(models[1]).toMatchObject({ serverless_mode: "standard", flagModes: [{ service_tier: "priority", usage_identifier: usage }] });
  expect(buildFireworksModel(models[1]!, existingModel())).toMatchObject({
    provider: undefined,
    experimental: { modes: { priority: { provider: { body: { service_tier: "priority" } } } } },
  });
});

test("updates Fireworks pricing and modalities while preserving authored facts", () => {
  const model = buildFireworksModel(
    catalogModel(),
    existingModel(),
  );

  expect(model).toMatchObject({
    attachment: true,
    tool_call: true,
    cost: { input: 1.4, output: 4.4, cache_read: 0.14 },
    limit: { context: 1_048_573, output: 262_144 },
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
    experimental: {
      modes: {
        priority: {
          cost: { input: 1.75, output: 5.5, cache_read: 0.175 },
          provider: { body: { service_tier: "priority" } },
        },
      },
    },
  });
});

test("derives cost from Fireworks when the local model has no cost", () => {
  const { cost: _, ...existing } = existingModel();
  const model = buildFireworksModel(catalogModel(), existing);

  expect(model.cost).toEqual({ input: 1.4, output: 4.4, cache_read: 0.14 });
});

test("uses the service-tier recipe for a priority-only model", () => {
  const priority = fireworksModel({ serverless_mode: "priority", service_tier: "priority" });
  const [model] = expandFireworksModels([priority]);

  expect(buildFireworksModel(model!, existingModel())).toMatchObject({
    provider: { body: { service_tier: "priority" } },
  });
});

test("clears a stale base service tier when the model returns to standard", () => {
  const model = buildFireworksModel(
    catalogModel({ service_tier: undefined }),
    {
      ...existingModel(),
      provider: { body: { service_tier: "priority" } },
    },
  );

  expect(model.provider).toBeUndefined();
});

test("keeps an authored priority mode when Fireworks lists no Priority row", () => {
  const priority = {
    cost: { input: 2, output: 4 },
    provider: { body: { service_tier: "priority" } },
  };
  const model = buildFireworksModel(
    catalogModel({ flagModes: [] }),
    { ...existingModel(), experimental: { modes: { priority } } },
  );

  expect(model.experimental).toEqual({ modes: { priority } });
});

test("a listed Priority row replaces an authored priority mode", () => {
  const model = buildFireworksModel(
    catalogModel(),
    {
      ...existingModel(),
      experimental: {
        modes: {
          priority: {
            cost: { input: 2, output: 4 },
            provider: { body: { service_tier: "priority" } },
          },
        },
      },
    },
  );

  expect(model.experimental).toEqual({
    modes: {
      priority: {
        cost: { input: 1.75, output: 5.5, cache_read: 0.175 },
        provider: { body: { service_tier: "priority" } },
      },
    },
  });
});

test("adds no priority mode when neither Fireworks nor the file has one", () => {
  const model = buildFireworksModel(catalogModel({ flagModes: [] }), existingModel());

  expect(model.experimental).toBeUndefined();
});

test("keeps an authored Priority multiplier in the file until Fireworks lists a Priority row", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fireworks-priority-"));
  const modelsDir = path.join(dir, "providers/fireworks-ai/models");
  const labPath = path.join(dir, "models/zhipuai/glm-5.3.toml");
  const filePath = path.join(modelsDir, "accounts/fireworks/models/example.toml");
  await mkdir(path.dirname(labPath), { recursive: true });
  await mkdir(path.dirname(filePath), { recursive: true });
  await Bun.write(labPath, Bun.file(path.join(import.meta.dir, "../../../models/zhipuai/glm-5.3.toml")));
  await Bun.write(filePath, `schema = 2
base_model = "zhipuai/glm-5.3"

[capabilities]
reasoning = { supported = true, effort = ["low", "high"] }
structured_output = true
cache = { implicit = true }

[cost.text.input]
price = 1
cache = { read = 0.1 }

[cost.text.output]
price = 2

[[cost.multipliers]]
when = { service_tier = { equals = "priority" } }
factor = 1.5

[experimental.modes.priority]
body = { service_tier = "priority" }
`);
  let rows = [fireworksModel({ input_modalities: ["text"] })];
  const provider = {
    ...fireworksAi,
    modelsDir,
    async fetchModels() {
      return { serverless: { object: "list" as const, data: rows }, inventory: [inventoryModel()] };
    },
  };

  try {
    // No Priority row: the new base price is written and the authored multiplier stays.
    await syncProvider(provider);
    let text = await Bun.file(filePath).text();
    expect(text).toContain("price = 1.4");
    expect(text).toContain("factor = 1.5");
    expect(text).toContain('[experimental.modes.priority]\nbody = { service_tier = "priority" }');
    await syncProvider(provider);
    expect(await Bun.file(filePath).text()).toBe(text);

    // A Priority row (1.25x) replaces the authored multiplier.
    rows = [
      ...rows,
      fireworksModel({
        input_modalities: ["text"],
        serverless_mode: "priority",
        service_tier: "priority",
        pricing: [
          { sku: "LLM input tokens (cached)", amount: "0.175", unit: "1M tokens" },
          { sku: "LLM input tokens (uncached)", amount: "1.75", unit: "1M tokens" },
          { sku: "LLM output tokens", amount: "5.5", unit: "1M tokens" },
        ],
      }),
    ];
    await syncProvider(provider);
    text = await Bun.file(filePath).text();
    expect(text).toContain("factor = 1.25");
    expect(text).not.toContain("factor = 1.5");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("uses serverless modalities as authoritative", () => {
  const model = buildFireworksModel(
    catalogModel({ input_modalities: ["text"] }),
    {
      ...existingModel(),
      attachment: true,
      modalities: { input: ["text", "image", "video"], output: ["text"] },
    },
  );

  expect(model.modalities?.input).toEqual(["text"]);
  expect(model.attachment).toBe(false);
});

test("uses Fireworks context length only as an upper bound", () => {
  const model = buildFireworksModel(
    catalogModel({ context_length: 131_072 }),
    existingModel(),
  );

  expect(model.limit?.context).toBe(131_072);
  expect(model.limit?.output).toBe(131_072);
});

test("does not report Fireworks embedding rows as missing generation models", () => {
  const embedding = catalogModel({ output_modalities: ["embeddings"] });

  expect(fireworksAi.sourceID(embedding)).toBeUndefined();
  expect(fireworksAi.translateModel(embedding, {
    existing: () => existingModel(),
    authored: () => existingModel(),
  })).toBeUndefined();
});

test("marks models with a List Models deprecation date as deprecated", () => {
  const retiring = {
    ...inventoryModel({ name: "accounts/fireworks/models/retiring" }),
    deprecationDate: { year: 2026, month: 11, day: 7 },
  };
  const live = inventoryModel({ name: "accounts/fireworks/models/live" });
  const inventoryOnly = {
    ...inventoryModel({ name: "accounts/fireworks/models/inventory-only" }),
    deprecationDate: { year: 2026, month: 11, day: 7 },
  };
  const models = mergeFireworksModels(
    [
      fireworksModel({ id: retiring.name, aliases: ["accounts/fireworks/routers/retiring-latest"] }),
      fireworksModel({ id: live.name }),
    ],
    [retiring, live, inventoryOnly],
  );

  expect(models.map((model) => [model.catalogId, model.deprecated])).toEqual([
    [retiring.name, true],
    ["accounts/fireworks/routers/retiring-latest", true],
    [live.name, undefined],
    [inventoryOnly.name, true],
  ]);
  expect(buildFireworksModel(models[1] as FireworksCatalogModel, existingModel()).status).toBe("deprecated");
  expect(buildFireworksModel(models[2] as FireworksCatalogModel, {
    ...existingModel(),
    status: "deprecated",
  }).status).toBeUndefined();
  expect(fireworksAi.translateModel(models[3]!, {
    existing: () => existingModel(),
    authored: () => ({ base_model: "example/example", cost: { input: 1, output: 2 } }),
  })?.model).toEqual({ base_model: "example/example", cost: { input: 1, output: 2 }, status: "deprecated" });
});

test("leaves model facts on the lab for base_model files", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fireworks-facts-"));
  const modelsDir = path.join(dir, "providers/fireworks-ai/models");
  // factorBaseModel reads the repository's lab files, the runner reads the temp copy.
  const labPath = path.join(dir, "models/zhipuai/glm-5.3.toml");
  const filePath = path.join(modelsDir, "accounts/fireworks/models/example.toml");
  await mkdir(path.dirname(labPath), { recursive: true });
  await mkdir(path.dirname(filePath), { recursive: true });
  await Bun.write(labPath, Bun.file(path.join(import.meta.dir, "../../../models/zhipuai/glm-5.3.toml")));
  await Bun.write(filePath, `# Host evidence stays in the header.
schema = 2
base_model = "zhipuai/glm-5.3"
name = "Example Host"
release_date = "2026-09-01"
last_updated = "2026-09-15"

[capabilities]
reasoning = { supported = true, effort = ["low", "high"] }
structured_output = true
system_updates = true
tools = { supported = true, updates = [] }
cache = { implicit = true }

[cost.text.input]
price = 1
cache = { read = 0.1 }

[cost.text.output]
price = 2
`);
  const provider = {
    ...fireworksAi,
    modelsDir,
    async fetchModels() {
      return {
        serverless: { object: "list" as const, data: [fireworksModel({ input_modalities: ["text"], pricing: [
          { sku: "LLM input tokens (cached)", amount: "0.1", unit: "1M tokens" as const },
          { sku: "LLM input tokens (uncached)", amount: "1", unit: "1M tokens" as const },
          { sku: "LLM output tokens", amount: "2", unit: "1M tokens" as const },
        ] })] },
        inventory: [inventoryModel()],
      };
    },
  };

  try {
    await syncProvider(provider);
    const text = await Bun.file(filePath).text();
    expect(text).not.toContain("release_date");
    expect(text).not.toContain("last_updated");
    expect(text).toContain('name = "Example Host"');
    expect(text).toContain("# Host evidence stays in the header.");
    expect(text).toContain("system_updates = true");
    expect(text).toContain("cache = { implicit = true }");
    expect(text).not.toContain("[modalities]");

    await syncProvider(provider);
    expect(await Bun.file(filePath).text()).toBe(text);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function fireworksModel(overrides: Partial<FireworksModel> = {}): FireworksModel {
  return {
    id: "accounts/fireworks/models/example",
    object: "model",
    serverless_mode: "standard",
    pricing: [
      { sku: "LLM input tokens (cached)", amount: "0.14", unit: "1M tokens" },
      { sku: "LLM input tokens (uncached)", amount: "1.4", unit: "1M tokens" },
      { sku: "LLM output tokens", amount: "4.4", unit: "1M tokens" },
    ],
    display_name: "Example",
    description: "Example reasoning model",
    context_length: 1_048_576,
    input_modalities: ["text", "image"],
    output_modalities: ["text"],
    created: 1_788_566_400,
    ...overrides,
  };
}

function inventoryModel(overrides: Partial<FireworksInventoryModel> = {}): FireworksInventoryModel {
  return {
    name: "accounts/fireworks/models/example",
    kind: "HF_BASE_MODEL",
    supportsServerless: true,
    ...overrides,
  };
}

function catalogModel(overrides: Partial<FireworksCatalogModel> = {}): FireworksCatalogModel {
  const model = fireworksModel(overrides);
  return {
    ...model,
    catalogId: overrides.catalogId ?? model.usage_identifier ?? model.id,
    flagModes: overrides.flagModes ?? [fireworksModel({
      serverless_mode: "priority",
      service_tier: "priority",
      pricing: [
        { sku: "LLM input tokens (cached)", amount: "0.175", unit: "1M tokens" },
        { sku: "LLM input tokens (uncached)", amount: "1.75", unit: "1M tokens" },
        { sku: "LLM output tokens", amount: "5.5", unit: "1M tokens" },
      ],
    })],
  };
}

function existingModel(): ExistingModel {
  return {
    name: "Example",
    description: "Example reasoning model",
    release_date: "2026-09-01",
    last_updated: "2026-09-01",
    attachment: false,
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
    temperature: true,
    tool_call: true,
    structured_output: true,
    open_weights: true,
    cost: { input: 1, output: 2 },
    limit: { context: 1_048_573, output: 262_144 },
    modalities: { input: ["text"], output: ["text"] },
  };
}

test("lists the Responses and Messages APIs after a Fireworks model's first table", () => {
  const extra = {
    responses: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/responses" } },
    messages: { sdk: { aisdk: "@ai-sdk/anthropic", opencodeai: "@opencode/ai/providers/anthropic-compatible" } },
  };
  // No table: the provider's Chat Completions API comes first.
  expect(chatApis(undefined)).toEqual({ "chat-completions": {}, ...extra });
  const first = { "chat-completions": { compatibility: { reasoning_field: "reasoning_content" } } };
  const once = chatApis(first);
  expect(Object.keys(once)).toEqual(["chat-completions", "responses", "messages"]);
  expect(once).toEqual({ ...first, ...extra });
  expect(chatApis(once)).toEqual(once);
});

test("keeps a System One model's APIs to System One", () => {
  const systemone = {
    systemone: {
      base_url: "https://api.fireworks.ai/inference/v1",
      sdk: { aisdk: "@ai-sdk/typesafe-ai", opencodeai: "@opencode/ai/providers/typesafe-ai/decisions" },
    },
  };
  expect(chatApis(systemone)).toEqual(systemone);
  // Responses and Messages tables written by an earlier sync are dropped.
  expect(chatApis({ ...systemone, responses: {}, messages: {} })).toEqual(systemone);
});

test("moves an alias to its new target's base_model and reports it", () => {
  const alias = catalogModel({
    id: "accounts/fireworks/models/kimi-k3p1-pro",
    catalogId: "accounts/fireworks/routers/kimi-latest",
    flagModes: [],
  });
  const old = { ...existingModel(), name: "Kimi Latest", description: "Kimi K3", base_model: "moonshotai/kimi-k3" };
  const target = { ...existingModel(), name: "Kimi K3.1 Pro", description: "Kimi K3.1 Pro", base_model: "moonshotai/kimi-k3.1-pro" };
  const files: Record<string, ExistingModel> = {
    [alias.catalogId]: old,
    [alias.id]: target,
  };
  const translated = fireworksAi.translateModel(alias, {
    existing: (id) => files[id],
    authored: (id) => id === alias.catalogId ? { name: "Kimi Latest" } as ExistingModel : undefined,
  });

  expect(translated && "model" in translated ? translated.model : undefined).toMatchObject({
    base_model: "moonshotai/kimi-k3.1-pro",
    name: "Kimi Latest",
  });
  // The old lab's description isn't carried over as an override.
  expect(translated && "model" in translated ? translated.model : undefined).not.toHaveProperty("description", "Kimi K3");
  expect(translated && "notices" in translated ? translated.notices : undefined).toEqual([
    expect.stringContaining("base_model moved from `moonshotai/kimi-k3` to `moonshotai/kimi-k3.1-pro`"),
  ]);

  const same = fireworksAi.translateModel(alias, {
    existing: (id) => id === alias.catalogId ? { ...old, base_model: "moonshotai/kimi-k3.1-pro" } : target,
    authored: () => undefined,
  });
  expect(same && "notices" in same ? same.notices : undefined).toBeUndefined();
});

test("reports embedding and reranker rows without a local file as missing", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fireworks-rerank-"));
  const modelsDir = path.join(dir, "providers/fireworks-ai/models");
  await mkdir(modelsDir, { recursive: true });
  const issues = spyOn(missingIssues, "openMissingModelIssues").mockResolvedValue([]);
  const reranker = "accounts/fireworks/models/qwen3-reranker-8b";
  const provider = {
    ...fireworksAi,
    modelsDir,
    async fetchModels() {
      return {
        serverless: {
          object: "list" as const,
          data: [
            fireworksModel(),
            fireworksModel({
              id: reranker,
              output_modalities: ["embeddings"],
              pricing: [{ sku: "Embedding input tokens", amount: "0.2", unit: "1M tokens" as const }],
            }),
          ],
        },
        inventory: [inventoryModel(), inventoryModel({ name: reranker, kind: "EMBEDDING_MODEL" })],
      };
    },
  };

  try {
    await syncProvider(provider, { openIssues: true });
    const reported = issues.mock.calls[0]?.[1] ?? [];
    expect(reported).toContain(reranker);
    // Legacy embeddings aren't in either source, so a missing file isn't news.
    expect(reported).not.toContain("BAAI/bge-small-en-v1.5");
  } finally {
    issues.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

test("keeps documented routes neither source lists, without rewriting or deleting them", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fireworks-documented-"));
  const modelsDir = path.join(dir, "providers/fireworks-ai/models");
  const us = path.join(modelsDir, "accounts/fireworks/routers/glm-5p3-us.toml");
  const labPath = path.join(dir, "models/zhipuai/glm-5.3.toml");
  await mkdir(path.dirname(labPath), { recursive: true });
  await Bun.write(labPath, Bun.file(path.join(import.meta.dir, "../../../models/zhipuai/glm-5.3.toml")));
  await mkdir(path.dirname(us), { recursive: true });
  const text = `# US-only route, https://docs.fireworks.ai/serverless/us-only-serverless
schema = 2
base_model = "zhipuai/glm-5.3"
name = "GLM 5.3 (US)"

[capabilities]
reasoning = { supported = true, effort = ["low", "high", "max"] }
structured_output = true
cache = { implicit = true }

[api.chat-completions]
base_url = "https://us.api.fireworks.ai/inference/v1"
compatibility = { reasoning_field = "reasoning_content" }

[api.responses]
base_url = "https://us.api.fireworks.ai/inference/v1"
sdk = { aisdk = "@ai-sdk/openai", opencodeai = "@opencode/ai/providers/openai-compatible/responses" }

[api.messages]
base_url = "https://us.api.fireworks.ai/inference/v1"
sdk = { aisdk = "@ai-sdk/anthropic", opencodeai = "@opencode/ai/providers/anthropic-compatible" }

[cost.text.input]
price = 2.1
cache = { read = 0.39 }

[cost.text.output]
price = 6.6
`;
  await Bun.write(us, text);
  const provider = {
    ...fireworksAi,
    modelsDir,
    async fetchModels() {
      return { serverless: { object: "list" as const, data: [fireworksModel()] }, inventory: [inventoryModel()] };
    },
  };

  // A route that only lists its own first table doesn't get the global Responses and Messages tables.
  const flex = path.join(modelsDir, "accounts/fireworks/routers/deepseek-v4p1-flash-1017-flex.toml");
  const flexText = text
    .replace(/\n\[api\.responses\][\s\S]*?(?=\n\[cost)/, "\n")
    .replaceAll('base_url = "https://us.api.fireworks.ai/inference/v1"\n', "");
  await Bun.write(flex, flexText);

  try {
    const result = await syncProvider(provider);
    expect(result.deleted).toBe(0);
    expect(await Bun.file(us).text()).toBe(text);
    expect(await Bun.file(flex).text()).toBe(flexText);
    expect(flexText).not.toContain("[api.responses]");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // Once a source lists the ID, the normal sync owns it and the curated entry steps aside.
  const listed = fireworksAi.parseModels({
    serverless: {
      object: "list",
      data: [fireworksModel({ serverless_mode: "us", usage_identifier: "accounts/fireworks/routers/glm-5p3-us" })],
    },
    inventory: [inventoryModel()],
  }).filter((model) => model.catalogId === "accounts/fireworks/routers/glm-5p3-us");
  expect(listed).toHaveLength(1);
  expect("documented" in listed[0]!).toBe(false);

  const documented = fireworksAi.parseModels({
    serverless: { object: "list", data: [fireworksModel()] },
    inventory: [inventoryModel()],
  }).filter((model) => "documented" in model).map((model) => model.catalogId);
  expect(documented).toContain("accounts/fireworks/routers/glm-5p3-flash-us");
  expect(documented).toContain("accounts/fireworks/models/ultramarine-1p5-flash");
});

test("keeps a base_url on existing Responses and Messages tables", () => {
  const us = "https://us.api.fireworks.ai/inference/v1";
  const apis = chatApis({
    "chat-completions": { base_url: us },
    responses: { base_url: us },
    messages: { base_url: us },
  });
  expect(apis.responses).toMatchObject({ base_url: us, sdk: { aisdk: "@ai-sdk/openai" } });
  expect(apis.messages).toMatchObject({ base_url: us, sdk: { aisdk: "@ai-sdk/anthropic" } });
});

test("preserves hand-added input modality kinds when Fireworks under-lists them", async () => {
  expect(
    withHandAddedKinds(["text"], {
      modalities: { input: ["text", "image/jpeg", "image/png", "video/mp4"] },
    }),
  ).toEqual(["text", "image", "video"]);
  expect(
    withHandAddedKinds(["text", "image"], {
      modalities: { input: ["text", "image/jpeg", "video/mp4"] },
    }),
  ).toEqual(["text", "image", "video"]);
  expect(withHandAddedKinds(["text", "image"], undefined)).toEqual(["text", "image"]);

  const dir = await mkdtemp(path.join(tmpdir(), "fireworks-modalities-"));
  const modelsDir = path.join(dir, "providers/fireworks-ai/models");
  const labPath = path.join(dir, "models/minimax/MiniMax-M3.toml");
  const filePath = path.join(modelsDir, "accounts/fireworks/models/example.toml");
  await mkdir(path.dirname(labPath), { recursive: true });
  await mkdir(path.dirname(filePath), { recursive: true });
  await Bun.write(labPath, Bun.file(path.join(import.meta.dir, "../../../models/minimax/MiniMax-M3.toml")));
  await Bun.write(filePath, `schema = 2
base_model = "minimax/MiniMax-M3"

[modalities]
input = ["text", "image/jpeg", "image/png", "image/gif", "image/webp", "video/mp4"]
output = ["text"]

[capabilities]
reasoning = { supported = true, effort = ["low", "medium", "high"] }
structured_output = true
cache = { implicit = true }

[limit]
context = 512_000
output = 512_000

[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }

[api.responses]
sdk = { aisdk = "@ai-sdk/openai", opencodeai = "@opencode/ai/providers/openai-compatible/responses" }

[api.messages]
sdk = { aisdk = "@ai-sdk/anthropic", opencodeai = "@opencode/ai/providers/anthropic-compatible" }

[cost.text.input]
price = 1
cache = { read = 0.1 }

[cost.text.output]
price = 2
`);
  const provider = {
    ...fireworksAi,
    modelsDir,
    async fetchModels() {
      return {
        serverless: {
          object: "list" as const,
          data: [fireworksModel({ input_modalities: ["text"], context_length: 512_000 })],
        },
        inventory: [inventoryModel()],
      };
    },
  };

  try {
    await syncProvider(provider);
    const text = await Bun.file(filePath).text();
    // Base price updated from API, while hand-added image + video MIME subset stays intact.
    expect(text).toContain("price = 1.4");
    expect(text).toContain('input = ["text", "image/jpeg", "image/png", "image/gif", "image/webp", "video/mp4"]');

    // Second run is a no-op.
    const second = await syncProvider(provider);
    expect(second.updated).toBe(0);
    expect(await Bun.file(filePath).text()).toBe(text);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("keeps standard cache_read for dated Kimi K3.2 Flash Flex promo until expiry", () => {
  const flexRow = (cached: string) => catalogModel({
    id: "accounts/fireworks/models/kimi-k3p2-flash",
    usage_identifier: "accounts/fireworks/routers/kimi-k3p2-flash-flex",
    serverless_mode: "flex",
    flagModes: [],
    pricing: [
      { sku: "LLM input tokens (cached)", amount: cached, unit: "1M tokens" },
      { sku: "LLM input tokens (uncached)", amount: "0.15", unit: "1M tokens" },
      { sku: "LLM output tokens", amount: "0.6", unit: "1M tokens" },
    ],
  });
  const existing = { ...existingModel(), cost: { input: 0.15, cache_read: 0.003, output: 0.6 } };

  // Active promo window (through 2027-01-31): API 0 keeps standard 0.003.
  expect(buildFireworksModel(flexRow("0"), existing, undefined, "2027-01-31").cost).toEqual({
    input: 0.15,
    cache_read: 0.003,
    output: 0.6,
  });
  // On/after 2027-02-01: API value wins even if still 0.
  expect(buildFireworksModel(flexRow("0"), existing, undefined, "2027-02-01").cost).toEqual({
    input: 0.15,
    cache_read: 0,
    output: 0.6,
  });
  // Different API price during the window: API value wins.
  expect(buildFireworksModel(flexRow("0.004"), existing, undefined, "2027-01-15").cost).toEqual({
    input: 0.15,
    cache_read: 0.004,
    output: 0.6,
  });
  // Open-ended free cached input on DeepSeek V4.1 Flash 1214 Flex stays 0.
  const dsFlex = catalogModel({
    id: "accounts/fireworks/models/deepseek-v4p1-flash-1214",
    usage_identifier: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex",
    serverless_mode: "flex",
    flagModes: [],
    pricing: [
      { sku: "LLM input tokens (cached)", amount: "0", unit: "1M tokens" },
      { sku: "LLM input tokens (uncached)", amount: "0.075", unit: "1M tokens" },
      { sku: "LLM output tokens", amount: "0.6", unit: "1M tokens" },
    ],
  });
  expect(buildFireworksModel(dsFlex, existing, undefined, "2027-01-15").cost).toEqual({
    input: 0.075,
    cache_read: 0,
    output: 0.6,
  });
});

test("syncProvider preserves Kimi K3.2 Flash Flex standard cache_read and dated promo multiplier", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fireworks-promo-"));
  const modelsDir = path.join(dir, "providers/fireworks-ai/models");
  const labPath = path.join(dir, "models/moonshotai/kimi-k3.2-flash.toml");
  const filePath = path.join(modelsDir, "accounts/fireworks/routers/kimi-k3p2-flash-flex.toml");
  await mkdir(path.dirname(labPath), { recursive: true });
  await mkdir(path.dirname(filePath), { recursive: true });
  await Bun.write(labPath, Bun.file(path.join(import.meta.dir, "../../../models/moonshotai/kimi-k3.2-flash.toml")));
  const initial = `schema = 2
base_model = "moonshotai/kimi-k3.2-flash"
name = "Kimi K3.2 Flash Flex"

[modalities]
input = ["text", "image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp"]
output = ["text"]

[capabilities]
reasoning = { supported = true, default = { type = "effort", value = "high" }, effort = ["none", "low", "high", "max"] }
structured_output = true
cache = { implicit = true }

[limit]
context = 1_048_573
output = 1_048_573

[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }
capabilities = { system_updates = true }

[api.responses]
sdk = { aisdk = "@ai-sdk/openai", opencodeai = "@opencode/ai/providers/openai-compatible/responses" }

[api.messages]
sdk = { aisdk = "@ai-sdk/anthropic", opencodeai = "@opencode/ai/providers/anthropic-compatible" }
capabilities = { tools = { search = true } }

[cost.text.input]
price = 0.15
cache = { read = 0.003 }

[cost.text.output]
price = 0.6

[[cost.multipliers]]
when = { date = { lt = "2027-02-01" } }
factor = { text = { input = { cache = { read = 0 } } } }
`;
  await Bun.write(filePath, initial);

  const provider = {
    ...fireworksAi,
    modelsDir,
    async fetchModels() {
      return {
        serverless: {
          object: "list" as const,
          data: [fireworksModel({
            id: "accounts/fireworks/models/kimi-k3p2-flash",
            usage_identifier: "accounts/fireworks/routers/kimi-k3p2-flash-flex",
            serverless_mode: "flex",
            context_length: undefined,
            pricing: [
              { sku: "LLM input tokens (cached)", amount: "0", unit: "1M tokens" },
              { sku: "LLM input tokens (uncached)", amount: "0.15", unit: "1M tokens" },
              { sku: "LLM output tokens", amount: "0.6", unit: "1M tokens" },
            ],
          })],
        },
        inventory: [inventoryModel({ name: "accounts/fireworks/models/kimi-k3p2-flash" })],
      };
    },
  };

  try {
    setSystemTime(new Date("2027-01-15T12:00:00Z"));
    const during = await syncProvider(provider);
    expect(during.updated).toBe(0);
    expect(await Bun.file(filePath).text()).toBe(initial);

    setSystemTime(new Date("2027-02-01T00:00:00Z"));
    const after = await syncProvider(provider);
    expect(after.updated).toBe(1);
    const updated = await Bun.file(filePath).text();
    expect(updated).toContain("cache = { read = 0 }");
    expect(updated).toContain('when = { date = { lt = "2027-02-01" } }');
  } finally {
    setSystemTime();
    await rm(dir, { recursive: true, force: true });
  }
});
