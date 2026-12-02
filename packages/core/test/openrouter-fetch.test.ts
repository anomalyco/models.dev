import { expect, test } from "bun:test";

import { openrouter, type OpenRouterModel } from "../src/sync/providers/openrouter.js";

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

const textModel = (id: string): OpenRouterModel => ({
  ...imageModel(id),
  architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  pricing: { prompt: "0.000001", completion: "0.000002" },
  supported_parameters: ["tools"],
} as unknown as OpenRouterModel);

async function fetchWith(
  images: string[],
  missing: Set<string>,
  requests: { url: string; init?: RequestInit }[] = [],
  text: { id: string; endpoints: number }[] = [],
) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, init });
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.includes("/videos/models")) return json({ data: [] });
    if (url.includes("output_modalities=speech")) return json({ data: images.map(imageModel) });
    if (url.includes("/api/v1/models/") && url.endsWith("/endpoints")) {
      const id = decodeURIComponent(url.split("/api/v1/models/")[1]!.replace(/\/endpoints$/, ""));
      return json({ data: { endpoints: Array(text.find((model) => model.id === id)!.endpoints).fill({}) } });
    }
    if (url.includes("/api/v1/models")) return json({ data: text.map((model) => textModel(model.id)) });
    const id = decodeURIComponent(url.split("/images/models/")[1]!.replace(/\/endpoints$/, ""));
    if (missing.has(id)) return new Response("not found", { status: 404 });
    return json({ endpoints: [] });
  }) as typeof fetch;
  try {
    return await openrouter.fetchModels();
  } finally {
    globalThis.fetch = original;
  }
}

test("an image model without an endpoints page is kept, flagged and reported", async () => {
  const raw = await fetchWith(["a/one", "a/two", "a/three"], new Set(["a/two"]));
  const models = openrouter.parseModels(raw);
  expect(models.find((model) => model.id === "a/two")?.image_endpoints_missing).toBe(true);
  expect(openrouter.sourceNotices(models)).toContain("a/two: no Images API endpoints page (404), so no image price");
});

test("catalog requests send no API key, so account settings can't filter the lists", async () => {
  const key = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  const requests: { url: string; init?: RequestInit }[] = [];
  try {
    await fetchWith(["a/one"], new Set(), requests, [{ id: "a/chat", endpoints: 1 }]);
  } finally {
    if (key === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = key;
  }
  expect(requests.map((request) => request.url).sort()).toEqual([
    "https://openrouter.ai/api/v1/images/models/a/one/endpoints",
    "https://openrouter.ai/api/v1/models/a/chat/endpoints",
    "https://openrouter.ai/api/v1/models?output_modalities=speech,transcription,embeddings,rerank,image,video",
    "https://openrouter.ai/api/v1/models?output_modalities=text,decisions",
    "https://openrouter.ai/api/v1/videos/models",
  ]);
  for (const { init } of requests) {
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
  }
});

test("a chat model no shared endpoint serves is skipped and reported", async () => {
  const raw = await fetchWith([], new Set(), [], [{ id: "a/served", endpoints: 2 }, { id: "a/byok", endpoints: 0 }]);
  const models = openrouter.parseModels(raw);
  const byok = models.find((model) => model.id === "a/byok")!;
  expect(byok.no_endpoints).toBe(true);
  expect(models.find((model) => model.id === "a/served")?.no_endpoints).toBeUndefined();
  expect(openrouter.translateModel(byok, {} as Parameters<typeof openrouter.translateModel>[1])).toBeUndefined();
  expect(openrouter.sourceNotices(models)).toContain("a/byok: no endpoint serves it (BYOK-only or retired), so it's skipped");
});

test("most image models answering 404 fails the fetch", async () => {
  const ids = ["a/1", "a/2", "a/3", "a/4", "a/5", "a/6"];
  expect(fetchWith(ids, new Set(ids.slice(0, 5)))).rejects.toThrow("answered 404 for 5 of 6 image models");
});
