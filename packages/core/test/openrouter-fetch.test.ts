import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildOpenRouterModel, fetchOpenRouterModels, openrouter, type OpenRouterModel } from "../src/sync/providers/openrouter.js";

const imageModel = (id: string): OpenRouterModel => ({
  id,
  name: id,
  created: 1_782_777_600,
  hugging_face_id: null,
  knowledge_cutoff: "2026-01-31",
  context_length: 0,
  architecture: { input_modalities: ["text"], output_modalities: ["image"] },
  pricing: { prompt: "0", completion: "0" },
  top_provider: { context_length: null, max_completion_tokens: null },
  supported_parameters: [],
} as unknown as OpenRouterModel);

const textModel = (id: string, prompt = "0.000001"): OpenRouterModel => ({
  ...imageModel(id),
  architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  pricing: { prompt, completion: "0.000002" },
  supported_parameters: ["tools"],
} as unknown as OpenRouterModel);

type Catalog = {
  // Chat rows each list returns, and the endpoints count each chat model's page lists.
  keyed?: OpenRouterModel[];
  open?: OpenRouterModel[];
  endpoints?: Record<string, number>;
  images?: string[];
  missing?: Set<string>;
  key?: string;
  // Replaces every chat model's endpoints page body.
  endpointsBody?: unknown;
  // Replaces specific chat models' endpoints page bodies.
  endpointBodies?: Record<string, unknown>;
  // Answers every chat model's endpoints page with this HTTP status instead.
  endpointsStatus?: number;
  // Answers specific chat models' endpoints pages with these HTTP statuses.
  endpointStatuses?: Record<string, number>;
  // Local model IDs already present in the test's isolated models directory.
  localFiles?: string[];
};

async function fetchWith(catalog: Catalog, requests: { url: string; auth: boolean }[] = []) {
  const original = globalThis.fetch;
  const key = process.env.OPENROUTER_API_KEY;
  if (catalog.key === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = catalog.key;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).has("authorization");
    requests.push({ url, auth });
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.includes("/videos/models")) return json({ data: [] });
    if (url.includes("output_modalities=speech")) return json({ data: (catalog.images ?? []).map(imageModel) });
    if (url.includes("/api/v1/models/") && url.endsWith("/endpoints")) {
      const id = decodeURIComponent(url.split("/api/v1/models/")[1]!.replace(/\/endpoints$/, ""));
      const status = catalog.endpointStatuses?.[id] ?? catalog.endpointsStatus;
      if (status !== undefined) return new Response("not found", { status });
      if (catalog.endpointBodies?.[id] !== undefined) return json(catalog.endpointBodies[id]);
      if (catalog.endpointsBody !== undefined) return json(catalog.endpointsBody);
      return json({ data: { endpoints: Array(catalog.endpoints?.[id] ?? 1).fill({}) } });
    }
    if (url.includes("/api/v1/models")) return json({ data: (auth ? catalog.keyed : catalog.open) ?? catalog.open ?? [] });
    const id = decodeURIComponent(url.split("/images/models/")[1]!.replace(/\/endpoints$/, ""));
    if (catalog.missing?.has(id)) return new Response("not found", { status: 404 });
    return json({ endpoints: [] });
  }) as typeof fetch;
  const modelsDir = mkdtempSync(path.join(tmpdir(), "openrouter-fetch-test-"));
  for (const id of catalog.localFiles ?? []) {
    const file = path.join(modelsDir, `${id}.toml`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "schema = 2\n");
  }
  try {
    return await fetchOpenRouterModels(modelsDir);
  } finally {
    rmSync(modelsDir, { recursive: true, force: true });
    globalThis.fetch = original;
    if (key === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = key;
  }
}

test("an image model without an endpoints page is kept, flagged and reported", async () => {
  const raw = await fetchWith({ images: ["a/one", "a/two", "a/three"], missing: new Set(["a/two"]) });
  const models = openrouter.parseModels(raw);
  expect(models.find((model) => model.id === "a/two")?.image_endpoints_missing).toBe(true);
  expect(openrouter.sourceNotices(models)).toContain("a/two: no Images API endpoints page (404), so no image price");
});

test("most image models answering 404 fails the fetch", async () => {
  const ids = ["a/1", "a/2", "a/3", "a/4", "a/5", "a/6"];
  expect(fetchWith({ images: ids, missing: new Set(ids.slice(0, 5)) })).rejects.toThrow("answered 404 for 5 of 6 image models");
});

test("without a key each list is fetched once, unauthenticated", async () => {
  const requests: { url: string; auth: boolean }[] = [];
  const raw = await fetchWith({ open: [textModel("a/chat")] }, requests);
  expect(requests.filter((request) => request.url.includes("/api/v1/models?"))).toHaveLength(2);
  expect(requests.every((request) => !request.auth)).toBe(true);
  expect(openrouter.sourceNotices(openrouter.parseModels(raw)).filter((notice) => notice.includes("without the API key"))).toEqual([]);
});

test("keyed rows win; rows hidden from the keyed list come from the unkeyed one and are reported", async () => {
  const requests: { url: string; auth: boolean }[] = [];
  const raw = await fetchWith({
    key: "sk-or-test",
    keyed: [textModel("a/shared", "0.000001")],
    open: [textModel("a/shared", "0.000009"), textModel("a/hidden"), textModel("a/shared:batch", "0.0000005")],
    images: ["a/image"],
  }, requests);
  const models = openrouter.parseModels(raw);
  expect(models.find((model) => model.id === "a/shared")?.pricing.prompt).toBe("0.000001");
  expect(models.find((model) => model.id === "a/shared")?.public_only).toBeUndefined();
  expect(models.find((model) => model.id === "a/shared")?.batch_variant?.pricing.prompt).toBe("0.0000005");
  expect(models.find((model) => model.id === "a/hidden")?.public_only).toBe(true);
  expect(openrouter.sourceNotices(models).filter((notice) => notice.includes("without the API key")).sort()).toEqual([
    "a/hidden: found only without the API key (hidden by the account's settings)",
    "a/shared:batch: found only without the API key (hidden by the account's settings)",
  ]);
  // Both lists are fetched with and without the key; only the public-only chat model's endpoints are checked.
  const lists = requests.filter((request) => request.url.includes("/api/v1/models?"));
  expect(lists.map((request) => request.auth).sort()).toEqual([false, false, true, true]);
  expect(requests.filter((request) => request.url.endsWith("/endpoints") && !request.url.includes("/images/")))
    .toEqual([{ url: "https://openrouter.ai/api/v1/models/a/hidden/endpoints", auth: false }]);
});

test("a public-only chat model no endpoint serves is skipped; keyed models aren't flagged", async () => {
  const raw = await fetchWith({
    key: "sk-or-test",
    keyed: [textModel("a/listed")],
    open: [textModel("a/listed"), textModel("a/byok"), textModel("~a/alias")],
    endpoints: { "a/byok": 0, "~a/alias": 0 },
  });
  const models = openrouter.parseModels(raw);
  const byok = models.find((model) => model.id === "a/byok")!;
  expect(byok.no_endpoints).toBe(true);
  expect(models.find((model) => model.id === "a/listed")?.no_endpoints).toBeUndefined();
  expect(models.find((model) => model.id === "~a/alias")?.no_endpoints).toBeUndefined();
  expect(openrouter.translateModel(byok, {} as Parameters<typeof openrouter.translateModel>[1])).toBeUndefined();
  expect(openrouter.sourceNotices(models)).toContain("a/byok: no shared endpoint serves it (BYOK-only or restricted access), so it's skipped");
});

test("every public-only chat model unserved is fine while a keyed control model lists endpoints", async () => {
  const hidden = ["a/1", "a/2", "a/3", "a/4", "a/5"];
  const requests: { url: string; auth: boolean }[] = [];
  const raw = await fetchWith({
    key: "sk-or-test",
    keyed: [textModel("a/served")],
    open: [textModel("a/served"), ...hidden.map((id) => textModel(id))],
    endpoints: Object.fromEntries(hidden.map((id) => [id, 0])),
  }, requests);
  const models = openrouter.parseModels(raw);
  expect(hidden.map((id) => models.find((model) => model.id === id)?.no_endpoints)).toEqual(hidden.map(() => true));
  expect(models.find((model) => model.id === "a/served")?.no_endpoints).toBeUndefined();
  expect(requests.map((request) => request.url)).toContain("https://openrouter.ai/api/v1/models/a/served/endpoints");
});

test("public-only chat models without endpoints fail the fetch when the control models list none either", async () => {
  const hidden = ["a/1", "a/2", "a/3", "a/4", "a/5"];
  expect(fetchWith({
    key: "sk-or-test",
    keyed: [textModel("a/served")],
    open: [textModel("a/served"), ...hidden.map((id) => textModel(id))],
    endpoints: Object.fromEntries([...hidden, "a/served"].map((id) => [id, 0])),
  })).rejects.toThrow("listed no endpoints for 5 of 5 public-only models, nor for 1 served control models");
});

test("an unserved public-only chat model fails the fetch when there's no control model to check", async () => {
  expect(fetchWith({
    key: "sk-or-test",
    keyed: [],
    open: [textModel("a/byok")],
    endpoints: { "a/byok": 0 },
  })).rejects.toThrow("listed no endpoints for 1 of 1 public-only models, nor for 0 served control models");
});

test("without a key, new chat models with zero endpoints are skipped while served ones pass", async () => {
  const requests: { url: string; auth: boolean }[] = [];
  const raw = await fetchWith({
    localFiles: ["a/existing"],
    open: [textModel("a/existing"), textModel("a/byok"), textModel("a/served")],
    endpoints: { "a/byok": 0, "a/served": 1 },
  }, requests);
  const models = openrouter.parseModels(raw);
  expect(models.find((model) => model.id === "a/byok")?.no_endpoints).toBe(true);
  expect(models.find((model) => model.id === "a/served")?.no_endpoints).toBeUndefined();
  expect(models.find((model) => model.id === "a/existing")?.no_endpoints).toBeUndefined();
  expect(requests.some((request) => request.url.endsWith("/a/existing/endpoints"))).toBe(false);
  expect(requests.every((request) => !request.auth)).toBe(true);
});

test("without a key, all new models unserved checks an existing catalog model as control", async () => {
  const requests: { url: string; auth: boolean }[] = [];
  const raw = await fetchWith({
    localFiles: ["a/existing"],
    open: [textModel("a/existing"), textModel("a/byok")],
    endpoints: { "a/existing": 1, "a/byok": 0 },
  }, requests);
  const models = openrouter.parseModels(raw);
  expect(models.find((model) => model.id === "a/byok")?.no_endpoints).toBe(true);
  expect(requests.some((request) => request.url.endsWith("/a/existing/endpoints"))).toBe(true);

  await expect(fetchWith({
    localFiles: ["a/existing"],
    open: [textModel("a/existing"), textModel("a/byok")],
    endpoints: { "a/existing": 0, "a/byok": 0 },
  })).rejects.toThrow("listed no endpoints for 1 of 1 new models, nor for 1 served control models");
});

test("a restricted model answering 404 on /endpoints is skipped while controls pass, and global 404 or 503 still fails", async () => {
  const raw = await fetchWith({
    key: "sk-or-test",
    keyed: [textModel("a/served")],
    open: [textModel("a/served"), textModel("a/restricted")],
    endpointStatuses: { "a/restricted": 404 },
    endpoints: { "a/served": 1 },
  });
  const models = openrouter.parseModels(raw);
  expect(models.find((model) => model.id === "a/restricted")?.no_endpoints).toBe(true);
  expect(models.find((model) => model.id === "a/served")?.no_endpoints).toBeUndefined();

  await expect(fetchWith({
    key: "sk-or-test",
    keyed: [textModel("a/served")],
    open: [textModel("a/served"), textModel("a/restricted")],
    endpointsStatus: 404,
  })).rejects.toThrow("listed no endpoints for 1 of 1 public-only models, nor for 1 served control models");

  await expect(fetchWith({
    key: "sk-or-test",
    keyed: [textModel("a/served")],
    open: [textModel("a/served"), textModel("a/restricted")],
    endpointStatuses: { "a/restricted": 503 },
  })).rejects.toThrow("OpenRouter request failed: 503");
});

test("a malformed endpoints response fails the fetch", async () => {
  expect(fetchWith({
    key: "sk-or-test",
    keyed: [textModel("a/served")],
    open: [textModel("a/served"), textModel("a/byok")],
    endpointsBody: { endpoints: [] },
  })).rejects.toThrow();
});

test("a priced chat model with no parameters is created when an endpoint works, and reported when none does", async () => {
  const design = { ...textModel("examplelab/design-1", "0.000004"), supported_parameters: [] } as OpenRouterModel;
  const noFiles = { existing: () => undefined, authored: () => undefined };

  const served = openrouter.parseModels(await fetchWith({ open: [design], endpointsBody: { data: { endpoints: [{ status: 0 }] } } }));
  const live = served.find((model) => model.id === design.id)!;
  expect(live.served_without_parameters).toBe(true);
  expect(openrouter.sourceID(live)).toBeUndefined();
  const translated = openrouter.translateModel(live, noFiles) as { model: Record<string, unknown> };
  expect(translated.model).toMatchObject({ tool_call: false, reasoning: false });

  const down = openrouter.parseModels(await fetchWith({ open: [design], endpointsBody: { data: { endpoints: [{ status: -10 }] } } }));
  const stub = down.find((model) => model.id === design.id)!;
  expect(stub.served_without_parameters).toBeUndefined();
  expect(openrouter.translateModel(stub, noFiles)).toBeUndefined();
  expect(openrouter.sourceID(stub)).toBe(design.id);
  expect(openrouter.skippedNotice([stub.id])).toEqual([
    "examplelab/design-1: listed as unavailable (a -1 price, or no parameters and no working endpoint), so no new file is created",
  ]);

  // A served stub never downgrades an existing file that has tools or reasoning on.
  const authored = { name: "Design 1", tool_call: true, reasoning: true } as never;
  const kept = openrouter.translateModel(live, { existing: () => authored, authored: () => authored });
  expect(kept).toEqual({ id: design.id, model: authored });
  const structured = { name: "Design 1", tool_call: false, reasoning: false, structured_output: true } as never;
  expect(openrouter.translateModel(live, { existing: () => structured, authored: () => structured })).toEqual({ id: design.id, model: structured });
  const sampled = { name: "Design 1", tool_call: false, reasoning: false, structured_output: false, temperature: true } as never;
  expect(openrouter.translateModel(live, { existing: () => sampled, authored: () => sampled })).toEqual({ id: design.id, model: sampled });
  // An existing file that already has them all off keeps syncing.
  const off = { name: "Design 1", tool_call: false, reasoning: false, structured_output: false, temperature: false } as never;
  expect(openrouter.translateModel(live, { existing: () => off, authored: () => off })).toMatchObject({ id: design.id, v2Set: expect.anything() });

  // A 404 or an unreadable endpoints page doesn't fail the fetch; the model stays unavailable.
  for (const catalog of [{ endpointsStatus: 404 }, { endpointsBody: { unexpected: true } }]) {
    const missing = openrouter.parseModels(await fetchWith({ open: [design], ...catalog })).find((model) => model.id === design.id)!;
    expect(missing.served_without_parameters).toBeUndefined();
    expect(openrouter.translateModel(missing, noFiles)).toBeUndefined();
    expect(openrouter.sourceID(missing)).toBe(design.id);
  }

  // Other HTTP failures still fail the fetch.
  expect(fetchWith({ open: [design], endpointsStatus: 503 })).rejects.toThrow("OpenRouter request failed: 503");

  // A router priced -1 is never checked and is reported the same way.
  const requests: { url: string; auth: boolean }[] = [];
  const router = { ...design, id: "examplelab/router", pricing: { prompt: "-1", completion: "-1" } } as OpenRouterModel;
  const routed = openrouter.parseModels(await fetchWith({ open: [router] }, requests)).find((model) => model.id === router.id)!;
  expect(requests.some((request) => request.url.endsWith("/examplelab/router/endpoints"))).toBe(false);
  expect(openrouter.translateModel(routed, noFiles)).toBeUndefined();
  expect(openrouter.sourceID(routed)).toBe(router.id);
});

const deepseekRow = (overrides: Partial<OpenRouterModel> = {}): OpenRouterModel => ({
  ...textModel("deepseek/deepseek-v4.1-flash-1214"),
  name: "DeepSeek: DeepSeek V4.1 Flash 1214",
  context_length: 1_048_576,
  top_provider: { context_length: 1_048_576, max_completion_tokens: 4_096 },
  ...overrides,
} as OpenRouterModel);

test("below-lab top_provider checks active /endpoints and caps at the lab output", async () => {
  // Another active endpoint >= lab (384,000) resolves to labOutput.
  const full = openrouter.parseModels(await fetchWith({
    key: "sk-or-test",
    keyed: [deepseekRow()],
    open: [deepseekRow()],
    endpointBodies: {
      "deepseek/deepseek-v4.1-flash-1214": {
        data: {
          endpoints: [
            { status: 0, context_length: 1_048_576, max_completion_tokens: 4_096 },
            { status: 0, context_length: 1_048_576, max_completion_tokens: 393_216 },
          ],
        },
      },
    },
  }));
  expect(full[0]!.endpoint_max_completion_tokens).toBe(384_000);

  // An active 90% placeholder on a full context resolves to labOutput.
  const placeholderFull = openrouter.parseModels(await fetchWith({
    key: "sk-or-test",
    keyed: [deepseekRow()],
    open: [deepseekRow()],
    endpointBodies: {
      "deepseek/deepseek-v4.1-flash-1214": {
        data: {
          endpoints: [
            { status: 0, context_length: 1_048_576, max_completion_tokens: 4_096 },
            { status: 0, context_length: 1_048_576, max_completion_tokens: 943_718 },
          ],
        },
      },
    },
  }));
  expect(placeholderFull[0]!.endpoint_max_completion_tokens).toBe(384_000);

  // An active 90% placeholder on a smaller endpoint context clamps to that endpoint's context_length.
  const placeholderSmall = openrouter.parseModels(await fetchWith({
    key: "sk-or-test",
    keyed: [deepseekRow()],
    open: [deepseekRow()],
    endpointBodies: {
      "deepseek/deepseek-v4.1-flash-1214": {
        data: {
          endpoints: [
            { status: 0, context_length: 1_048_576, max_completion_tokens: 4_096 },
            { status: 0, context_length: 262_144, max_completion_tokens: 235_929 },
          ],
        },
      },
    },
  }));
  expect(placeholderSmall[0]!.endpoint_max_completion_tokens).toBe(262_144);

  // Inactive endpoints (status !== 0) are ignored; the highest active endpoint wins.
  const capped = openrouter.parseModels(await fetchWith({
    key: "sk-or-test",
    keyed: [deepseekRow()],
    open: [deepseekRow()],
    endpointBodies: {
      "deepseek/deepseek-v4.1-flash-1214": {
        data: {
          endpoints: [
            { status: 0, context_length: 1_048_576, max_completion_tokens: 32_768 },
            { status: 0, context_length: 1_048_576, max_completion_tokens: 131_072 },
            { status: -1, context_length: 1_048_576, max_completion_tokens: 384_000 },
          ],
        },
      },
    },
  }));
  expect(capped[0]!.endpoint_max_completion_tokens).toBe(131_072);
});

test("above-lab, placeholder, null, override and decision rows skip /endpoints output lookup", async () => {
  const rows = [
    deepseekRow({ top_provider: { context_length: 1_048_576, max_completion_tokens: 393_216 } }),
    deepseekRow({ id: "deepseek/deepseek-v4.1-flash-1214:free", top_provider: { context_length: 1_048_576, max_completion_tokens: 943_718 } }),
    deepseekRow({ id: "deepseek/deepseek-v4.1-flash-1214:tee", top_provider: { context_length: 1_048_576, max_completion_tokens: null } }),
    deepseekRow({ id: "minimax/minimax-01", context_length: 1_000_192, top_provider: { context_length: 1_000_192, max_completion_tokens: 4_096 } }),
    deepseekRow({
      id: "typesafe/jev-1.13",
      architecture: { input_modalities: ["text"], output_modalities: ["decisions"] },
      supported_parameters: [],
      top_provider: { context_length: 131_072, max_completion_tokens: 1 },
    }),
  ];
  const requests: { url: string; auth: boolean }[] = [];
  const models = openrouter.parseModels(await fetchWith({ key: "sk-or-test", keyed: rows, open: rows }, requests));
  expect(requests.filter((request) => request.url.endsWith("/endpoints"))).toEqual([]);
  const translated = openrouter.translateModel(
    models.find((m) => m.id === "deepseek/deepseek-v4.1-flash-1214")!,
    { existing: () => undefined, authored: () => undefined },
  ) as { model: { limit?: { output?: number } } };
  expect(translated.model.limit?.output).toBeUndefined();
});

test("below-lab /endpoints 404 or zero active endpoints falls back to top_provider; 503 throws", async () => {
  const notFound = openrouter.parseModels(await fetchWith({
    key: "sk-or-test",
    keyed: [deepseekRow()],
    open: [deepseekRow()],
    endpointStatuses: { "deepseek/deepseek-v4.1-flash-1214": 404 },
  }));
  expect(notFound[0]!.endpoint_max_completion_tokens).toBeUndefined();
  expect((buildOpenRouterModel(notFound[0]!, undefined) as { limit?: { output?: number } }).limit?.output).toBe(4_096);

  const noneActive = openrouter.parseModels(await fetchWith({
    key: "sk-or-test",
    keyed: [deepseekRow()],
    open: [deepseekRow()],
    endpointBodies: {
      "deepseek/deepseek-v4.1-flash-1214": {
        data: {
          endpoints: [
            { status: -1, context_length: 1_048_576, max_completion_tokens: 384_000 },
            { status: 0, context_length: 1_048_576, max_completion_tokens: null },
            { status: 0, context_length: 1_048_576, max_completion_tokens: 0 },
          ],
        },
      },
    },
  }));
  expect(noneActive[0]!.endpoint_max_completion_tokens).toBeUndefined();
  expect((buildOpenRouterModel(noneActive[0]!, undefined) as { limit?: { output?: number } }).limit?.output).toBe(4_096);

  await expect(fetchWith({
    key: "sk-or-test",
    keyed: [deepseekRow()],
    open: [deepseekRow()],
    endpointStatuses: { "deepseek/deepseek-v4.1-flash-1214": 503 },
  })).rejects.toThrow("OpenRouter request failed: 503");
});

test("rolling ~ alias queries alias_target.slug preserving :tee and deduplicates with its target", async () => {
  const target = deepseekRow({
    id: "deepseek/deepseek-v4.1-flash-1214:tee",
    top_provider: { context_length: 1_048_576, max_completion_tokens: 65_536 },
  });
  const alias = deepseekRow({
    id: "~deepseek/deepseek-flash-latest:tee",
    name: "DeepSeek: DeepSeek Flash Latest (TEE)",
    alias_target: { slug: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek: DeepSeek V4.1 Flash 1214" },
    top_provider: { context_length: 1_048_576, max_completion_tokens: 65_536 },
  });
  const requests: { url: string; auth: boolean }[] = [];
  const models = openrouter.parseModels(await fetchWith({
    key: "sk-or-test",
    keyed: [target, alias],
    open: [target, alias],
    endpointBodies: {
      "deepseek/deepseek-v4.1-flash-1214:tee": {
        data: {
          endpoints: [
            { status: 0, context_length: 1_048_576, max_completion_tokens: 65_536 },
            { status: 0, context_length: 1_048_576, max_completion_tokens: 393_216 },
          ],
        },
      },
    },
  }, requests));
  expect(requests.filter((request) => request.url.endsWith("/endpoints")).map((request) => request.url)).toEqual([
    "https://openrouter.ai/api/v1/models/deepseek/deepseek-v4.1-flash-1214:tee/endpoints",
  ]);
  const parsedTarget = models.find((m) => m.id === target.id)!;
  const parsedAlias = models.find((m) => m.id === alias.id)!;
  expect(parsedTarget.endpoint_max_completion_tokens).toBe(384_000);
  expect(parsedAlias.endpoint_max_completion_tokens).toBe(384_000);
  const builtAlias = buildOpenRouterModel(parsedAlias, undefined);
  expect("base_model" in builtAlias).toBe(false);
  expect(builtAlias.limit?.output).toBe(384_000);
});
