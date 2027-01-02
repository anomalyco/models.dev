import { expect, test } from "bun:test";

import { groups, syncProviderMatrix } from "../src/sync/index.js";
import {
  buildProBroModel,
  fetchProBroSources,
  parseModels,
  parseProBroMediaPrice,
  parseProBroRate,
  ProBroCatalog,
  probro,
  resolveProBroBaseModel,
  resolveProBroBaseModelInfo,
} from "../src/sync/providers/probro.js";

const catalog = {
  active: ["paid", "img", "vid", "tts", "asr", "emb", "dec", "virtual", "merged", "hydra"],
  activeUncensored: ["hidden", "merged"],
  data: [
    {
      id: "paid",
      kind: "chat",
      price: "0.5 / 1.5",
      modalities: ["image", "text", "file"],
      context_length: 1_000_000,
      card: [0, 0, "Paid Model", "RU", "Paid description"],
      capabilities: { reasoning: true, tools: true },
    },
    { id: "hidden", kind: "chat", price: "0.25 / 0.5", modalities: ["text"] },
    { id: "img", kind: "image", price: "0.02", unit: "image", modalities: ["text", "image"], tiers: ["1k"] },
    {
      id: "vid",
      kind: "video",
      price: "0.1 / 0.2",
      unit: "video",
      modalities: ["text", "image"],
      tiers: ["720p", "1080p"],
    },
    { id: "tts", kind: "tts", price: "0.15", unit: "тыс. символов", modalities: ["text"] },
    { id: "asr", kind: "asr", price: "0.004", unit: "мин без keyterm", modalities: ["audio", "text"] },
    { id: "emb", kind: "embedding", price: "0.02 / 0", modalities: ["text"] },
    {
      id: "dec",
      kind: "decision",
      price: "0.05 / 0",
      modalities: ["text"],
      context_length: 32_768,
      image_input: true,
    },
    {
      id: "virtual",
      kind: "chat",
      price: "по выбранному маршруту",
      unit: "млн вход / выход",
      modalities: ["text", "image", "file"],
      context_length: 1_000_000,
      virtual: true,
      card: [1, 0, "Virtual Router", "RU", "Virtual router description"],
    },
    { id: "merged", kind: "chat", price: "0.6 / 1.2", modalities: ["text", "image"], card: [5, 4, "Merged Model"] },
    { id: "merged", kind: "chat", price: "0.6 / 1.2", modalities: ["text", "file", "image"], context_length: 262_144 },
    { id: "hydra", kind: "chat", price: "0.3 / 0.6", modalities: ["text"], context_length: 1_048_576, card: [5, 2, "Hydra 1 Flash"] },
    { id: "inactive", kind: "chat", price: "0 / 0" },
  ],
  rates: { paid: "0.5 / 1.5", hidden: "0.25 / 0.5", merged: "0.6 / 1.2", emb: "0.02 / 0", dec: "0.05 / 0" },
};

const opencode = {
  providers: {
    probro: {
      models: {
        paid: {
          capabilities: {
            input: ["text", "image", "pdf"],
            output: ["text"],
            reasoning: { supported: true },
            tools: false,
          },
          limit: { context: 1_000_000, output: 8_192 },
        },
        img: { capabilities: { input: ["text", "image"], output: ["image"] }, limit: { context: 4_096, output: 1_024 } },
        virtual: {
          capabilities: {
            input: ["text", "image", "pdf", "audio", "video"],
            output: ["text"],
            reasoning: { supported: true },
            tools: true,
          },
          limit: { context: 1_000_000, output: 8_192 },
        },
      },
    },
  },
};

const context = { existing: () => undefined, authored: () => undefined };

test("ProBro is registered for scheduled sync and fetches both public sources without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === probro.id)).toBe(true);
  expect(groups.aggregators).toContain("probro");

  const requests: Request[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    requests.push(request);
    return request.url.includes("/v1/catalog")
      ? Response.json(catalog)
      : Response.json(opencode);
  }) as unknown as typeof fetch;
  const fetched = await fetchProBroSources(fetcher);
  expect(requests.map((request) => request.url)).toEqual([
    "https://probro.xyz/v1/catalog",
    "https://probro.xyz/opencode/start?format=json&provider=probro",
  ]);
  expect(requests.every((request) => request.headers.get("authorization") === null)).toBe(true);
  expect(fetched.opencode).toEqual(opencode);

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  await expect(fetchProBroSources(unavailable)).rejects.toThrow("503");

  const catalogOnly = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    return url.includes("/v1/catalog")
      ? Response.json(catalog)
      : new Response("no opencode", { status: 404 });
  }) as unknown as typeof fetch;
  expect((await fetchProBroSources(catalogOnly)).opencode).toBeUndefined();
});

test("catalog validation rejects malformed input but tolerates merged duplicate rows", () => {
  expect(() => ProBroCatalog.parse({ active: [], data: [{ id: "m", kind: "chat", price: "1 / 2" }] })).toThrow("no active models");
  expect(() => ProBroCatalog.parse({
    active: ["m"],
    data: [{ id: "m", kind: "chat", price: "1 / -2" }],
    rates: {},
  })).toThrow("token price");
  expect(() => ProBroCatalog.parse({
    active: ["m", "m"],
    data: [{ id: "m", kind: "chat", price: "1 / 2" }],
  })).toThrow("duplicate active");
  expect(() => ProBroCatalog.parse({
    active: ["m"],
    activeUncensored: ["u", "u"],
    data: [{ id: "m", kind: "chat", price: "1 / 2" }, { id: "u", kind: "chat", price: "1 / 2" }],
  })).toThrow("duplicate active uncensored");
  expect(() => ProBroCatalog.parse({
    active: ["m"],
    data: [{ id: "m", kind: "chat", price: "1 / 2" }, { id: "m", kind: "embedding", price: "1 / 0" }],
  })).toThrow("conflicting kinds");
  expect(() => ProBroCatalog.parse({ active: ["missing"], data: [{ id: "m", kind: "chat", price: "1 / 2" }] })).toThrow("no catalog row");
  expect(() => ProBroCatalog.parse({ active: ["x"], data: [{ id: "x", kind: "unknown", price: "1 / 2" }] })).toThrow("Unsupported");
  expect(() => ProBroCatalog.parse({
    active: ["m"],
    data: [{ id: "m", kind: "chat", price: "not-a-price" }],
    rates: {},
  })).toThrow("token price");
  expect(() => ProBroCatalog.parse({
    active: ["m"],
    data: [{ id: "m", kind: "image", price: "1", unit: "video" }],
  })).toThrow("media price");
  expect(() => ProBroCatalog.parse({
    active: ["m"],
    data: [{ id: "m", kind: "video", price: "0.1 / 0.2", unit: "video", tiers: ["720p"] }],
  })).toThrow("media price");
  expect(() => ProBroCatalog.parse({
    active: ["m"],
    activeUncensored: ["m"],
    data: [{ id: "m", kind: "chat", price: "1 / 2" }, { id: "m", kind: "chat", price: "1 / 2" }],
  })).not.toThrow();
});

test("token and media prices parse in ProBro units", () => {
  expect(parseProBroRate("0.122 / 0.61", undefined)).toEqual({ input: 0.122, output: 0.61 });
  expect(parseProBroRate("1 / 2", "0.5 / 1")).toEqual({ input: 1, output: 2 });
  expect(parseProBroRate(undefined, "0 / 0")).toEqual({ input: 0, output: 0 });
  expect(parseProBroRate(undefined, "bad")).toBeUndefined();
  expect(parseProBroMediaPrice("0.01464", "image", "image", [])).toEqual({ values: [0.01464], unit: "image", tiers: [] });
  expect(parseProBroMediaPrice("0.061 / 0.122 / 0.244", "video", "video", ["480p", "720p", "1080p"])).toEqual({
    values: [0.061, 0.122, 0.244],
    unit: "video",
    tiers: ["480p", "720p", "1080p"],
  });
  expect(parseProBroMediaPrice("0.16592", "тыс. символов", "tts", [])).toEqual({
    values: [0.16592],
    unit: "тыс. символов",
    tiers: [],
  });
  expect(parseProBroMediaPrice("0.016592", "мин без keyterm", "asr", [])).toEqual({
    values: [0.016592],
    unit: "мин без keyterm",
    tiers: [],
  });
  expect(parseProBroMediaPrice("0.0192", "wrong", "tts", [])).toBeUndefined();
});

test("active routes across all model kinds become source models", () => {
  const models = parseModels({ catalog, opencode });
  expect(models.map((model) => model.id)).toEqual([
    "asr", "dec", "emb", "hidden", "hydra", "img", "merged", "paid", "tts", "vid", "virtual",
  ]);
  const paid = models.find((model) => model.id === "paid")!;
  expect(paid).toMatchObject({
    kind: "chat",
    inputModalities: ["text", "image", "pdf"],
    outputModalities: ["text"],
    contextLength: 1_000_000,
    outputLimit: 8_192,
    reasoning: true,
    tools: false,
    input: 0.5,
    output: 1.5,
    name: "Paid Model",
    description: "Paid description",
  });
  const merged = models.find((model) => model.id === "merged")!;
  expect(merged.inputModalities).toEqual(["text", "image", "pdf"]);
  expect(merged.contextLength).toBe(262_144);
  expect(merged.name).toBe("Merged Model");
  expect(models.find((model) => model.id === "img")).toMatchObject({
    kind: "image",
    inputModalities: ["text", "image"],
    outputModalities: ["image"],
    contextLength: 4_096,
    mediaPrice: { values: [0.02], unit: "image", tiers: ["1k"] },
  });
  expect(models.find((model) => model.id === "vid")?.mediaPrice).toEqual({
    values: [0.1, 0.2],
    unit: "video",
    tiers: ["720p", "1080p"],
  });
  expect(models.find((model) => model.id === "tts")?.mediaPrice?.unit).toBe("тыс. символов");
  expect(models.find((model) => model.id === "asr")?.mediaPrice?.unit).toBe("мин без keyterm");
  expect(models.find((model) => model.id === "emb")).toMatchObject({
    kind: "embedding",
    inputModalities: ["text"],
    outputModalities: ["embedding"],
    input: 0.02,
    output: 0,
  });
  expect(models.find((model) => model.id === "dec")).toMatchObject({
    kind: "decision",
    inputModalities: ["text", "image"],
    outputModalities: ["decision"],
    contextLength: 32_768,
    input: 0.05,
    output: 0,
  });
  expect(models.find((model) => model.id === "virtual")).toMatchObject({
    kind: "chat",
    virtual: true,
    name: "Virtual Router",
    description: "Virtual router description",
    inputModalities: ["text", "image", "pdf", "audio", "video"],
    outputLimit: 8_192,
    reasoning: true,
    tools: true,
  });
  expect(models.find((model) => model.id === "hidden")?.uncensored).toBe(true);
});

test("catalog-only parsing falls back when the OpenCode config is unavailable", () => {
  const models = parseModels({ catalog });
  expect(models.find((model) => model.id === "paid")).toMatchObject({
    inputModalities: ["text", "image", "pdf"],
    contextLength: 1_000_000,
    reasoning: true,
    tools: true,
  });
  expect(models.find((model) => model.id === "img")?.outputModalities).toBeUndefined();
  expect(() => parseModels({ active: ["x"], data: [{ id: "x", kind: "unknown", price: "1 / 2" }] })).toThrow();
});

test("resolves ProBro IDs to lab models, including variants, aliases and media routes", () => {
  for (const [id, base] of [
    ["claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"],
    ["gpt-6-2-sol", "openai/gpt-6.2-sol"],
    ["glm-5-4", "zhipuai/glm-5.4"],
    ["tee-glm-5-4", "zhipuai/glm-5.4"],
    ["qwen3-6-27b", "alibaba/qwen3.6-27b"],
    ["hy4-1-flash", "tencent/hy4.1-flash"],
    ["muse-glimmer-1-5", "meta/muse-glimmer-1.5"],
    ["doubao-seed-2-1-pro", "bytedance-seed/seed-2.1-pro"],
    ["macaron-v1-1-venti-max", "mindlab/macaron-v1.1-venti"],
    ["gemma-4-26b-a4b-uncensored", "google/gemma-4-26b-a4b-it"],
    ["qwen4-35b-a3b-fp8-abliterated", "alibaba/qwen4-35b-a3b"],
    ["deepseek-v4-1-flash-1214-uncensored-thinking", "deepseek/deepseek-v4.1-flash-1214"],
    ["nemochonk-nano-95b-a7b-uncensored", "mistral/mistral-5-nano"],
    ["muse-image-2", "meta/muse-image-2.0"],
    ["qwen-image-3-5", "alibaba/qwen-image-3.5"],
    ["wan-3-0-spicy-i2v", "alibaba/wan3.0-video"],
    ["bytedance-seedance-2-6", "bytedance-seed/seedance-2.6"],
    ["eleven-v4", "elevenlabs/eleven_v4"],
    ["asr", "nvidia/nemotron-3.5-asr-streaming-multilingual-0.6b"],
    ["bge-m3", "baai/bge-m3"],
    ["gpt-6-luna-decisions", "openai/gpt-6-luna"],
    ["liquid-d1", "liquid/d1"],
  ] as const) {
    expect(resolveProBroBaseModel(id)).toBe(base);
  }
  expect(resolveProBroBaseModelInfo("deepseek-v4-1-flash-1214-uncensored-thinking")).toEqual({
    baseModel: "deepseek/deepseek-v4.1-flash-1214",
    nameSuffix: "Uncensored Thinking",
  });
  for (const id of ["hydra-1-flash", "alia-40b-instruct", "chroma", "pplx-embed-v2-context-9b", "kev-9b", "no-such-model"]) {
    expect(resolveProBroBaseModel(id)).toBeUndefined();
  }
});

test("chat overrides carry context, exact modalities and host controls", () => {
  const built = buildProBroModel({
    id: "qwen3-8-max",
    kind: "chat",
    input: 1,
    output: 2,
    inputModalities: ["text", "pdf", "image"],
    contextLength: 400_000,
    reasoning: true,
    tools: true,
  }, undefined)!;
  expect(built.v2).toMatchObject({
    schema: 2,
    base_model: "alibaba/qwen3.8-max",
    limit: { context: 400_000, output: 8_192 },
    cost: { text: { input: { price: 1 }, output: { price: 2 } } },
  });
  expect(built.v2.modalities).toMatchObject({ output: ["text"] });
  expect((built.v2.modalities as { input: string[] }).input).toContain("image/jpeg");
  expect((built.v2.modalities as { input: string[] }).input).toContain("application/pdf");
  expect(built.v2.capabilities).toMatchObject({
    reasoning: {
      supported: true,
      toggle: true,
      effort: ["low", "medium", "xhigh"],
      budget: { min: 0, max: 262_144 },
    },
    top_k: false,
  });
  expect(built.header).toContain("# Toggle: enable_thinking true|false");
  expect(built.header).toContain("# Effort: reasoning_effort = low|medium|xhigh");

  const astra = buildProBroModel({
    id: "gpt-6-2-astra-pro",
    kind: "chat",
    name: "GPT-6.2 Astra Pro",
    input: 9.76,
    output: 48.8,
    inputModalities: ["text", "image"],
    reasoning: true,
    tools: true,
  }, undefined)!;
  expect(astra.v2).toMatchObject({
    base_model: "openai/gpt-6.2-astra",
    name: "GPT-6.2 Astra Pro",
    cost: { text: { input: { price: 9.76 }, output: { price: 48.8 } } },
  });

  const unsupported = buildProBroModel({
    id: "qwen3-coder-next",
    kind: "chat",
    input: 0.1464,
    output: 0.976,
    inputModalities: ["text"],
    reasoning: false,
    tools: false,
  }, undefined)!;
  expect(unsupported.v2).toMatchObject({
    base_model: "alibaba/qwen3-coder-next",
    capabilities: { tools: { supported: false }, top_k: false },
  });
  expect(unsupported.v2.capabilities).not.toHaveProperty("reasoning");

  const omittedInput = buildProBroModel({
    id: "gpt-6-3-astra",
    kind: "chat",
    input: 1,
    output: 2,
    inputModalities: ["text"],
    contextLength: 500_000,
    reasoning: true,
    tools: true,
  }, undefined)!;
  expect(omittedInput.v2.base_model_omit).toEqual(["limit.input"]);
});

test("media, embedding and decision overrides use the right contracts and units", () => {
  const image = buildProBroModel({
    id: "qwen-image-3-5",
    kind: "image",
    inputModalities: ["text"],
    outputModalities: ["image"],
    mediaPrice: { values: [0.01464], unit: "image", tiers: [] },
  }, undefined)!;
  expect(image.v2).toMatchObject({
    schema: 2,
    v2_only: true,
    base_model: "alibaba/qwen-image-3.5",
    modalities: { input: ["text"], output: ["image/png"] },
    api: { images: { sdk: { opencodeai: "@opencode/ai/providers/openai-compatible/images" } } },
    cost: { image: { output: { unit: "image", price: 0.01464 } } },
  });

  const video = buildProBroModel({
    id: "wan-3-0-spicy-i2v",
    kind: "video",
    inputModalities: ["text", "image"],
    mediaPrice: { values: [0.061, 0.122, 0.244], unit: "video", tiers: ["480p", "720p", "1080p"] },
  }, undefined)!;
  expect(video.v2).toMatchObject({
    v2_only: true,
    base_model: "alibaba/wan3.0-video",
    modalities: { output: ["video/mp4"] },
    api: { videos: { sdk: { aisdk: "none", opencodeai: "none" } } },
    cost: {
      video: {
        output: {
          unit: "second",
          price: 0.061,
          overrides: [
            { when: { resolution: { equals: "720p" } }, price: 0.122 },
            { when: { resolution: { equals: "1080p" } }, price: 0.244 },
          ],
        },
      },
    },
  });

  const speech = buildProBroModel({
    id: "eleven-v4",
    kind: "tts",
    inputModalities: ["text"],
    mediaPrice: { values: [0.16592], unit: "тыс. символов", tiers: [] },
  }, undefined)!;
  expect(speech.v2).toMatchObject({
    v2_only: true,
    base_model: "elevenlabs/eleven_v4",
    api: { speech: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/speech" } } },
    cost: { text: { input: { unit: "character", price: 165.92 } } },
  });

  const transcription = buildProBroModel({
    id: "scribe-v3",
    kind: "asr",
    inputModalities: ["audio"],
    mediaPrice: { values: [0.0122], unit: "мин без keyterm", tiers: [] },
  }, undefined)!;
  expect(transcription.v2).toMatchObject({
    v2_only: true,
    base_model: "elevenlabs/scribe_v3",
    modalities: { input: ["audio/aac", "audio/aiff", "audio/flac", "audio/mp4", "audio/mpeg", "audio/ogg", "audio/opus", "audio/wav", "audio/webm"], output: ["text"] },
    api: { transcriptions: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/transcriptions" } } },
    cost: { audio: { input: { unit: "minute", price: 0.0122 } } },
  });

  const embedding = buildProBroModel({
    id: "bge-m3",
    kind: "embedding",
    input: 0.0122,
    output: 0,
    inputModalities: ["text"],
  }, undefined)!;
  expect(embedding.v2).toMatchObject({
    v2_only: true,
    base_model: "baai/bge-m3",
    api: { embeddings: { sdk: { aisdk: "@ai-sdk/openai-compatible", opencodeai: "@opencode/ai/providers/openai-compatible/embeddings" } } },
    cost: { text: { input: { price: 0.0122 } } },
  });

  const decision = buildProBroModel({
    id: "gpt-6-luna-decisions",
    kind: "decision",
    name: "GPT-6 Luna Decisions",
    input: 0.122,
    output: 0,
    inputModalities: ["text"],
    contextLength: 500_000,
  }, undefined)!;
  expect(decision.v2).toMatchObject({
    v2_only: true,
    base_model: "openai/gpt-6-luna",
    type: "decision",
    name: "GPT-6 Luna Decisions",
    modalities: { input: ["text"], output: ["decision"] },
    capabilities: {
      tools: { supported: false },
      reasoning: { supported: false },
      structured_output: true,
    },
    limit: { context: 500_000, output: 0 },
    base_model_omit: ["limit.input"],
    api: {
      systemone: {
        path: "/decisions",
        compatibility: { media_input: "state" },
        sdk: { aisdk: "@ai-sdk/typesafe-ai", opencodeai: "@opencode/ai/providers/typesafe-ai/decisions" },
      },
    },
    cost: { text: { input: { price: 0.122 }, output: { price: 0 } } },
  });
});

test("full provider models cover Hydra, virtual routers and host-only catalog entries", () => {
  const hydra = probro.translateModel({
    id: "hydra-1-flash",
    kind: "chat",
    name: "Hydra 1 Flash",
    input: 0.183,
    output: 0.61,
    inputModalities: ["text"],
    contextLength: 1_048_576,
    reasoning: true,
    tools: true,
  }, context);
  expect(hydra).toMatchObject({
    id: "hydra-1-flash",
    v2: {
      schema: 2,
      name: "Hydra 1 Flash",
      open_weights: true,
      release_date: "2026-12-17",
      limit: { context: 1_048_576, output: 8_192 },
      cost: { text: { input: { price: 0.183 }, output: { price: 0.61 } } },
    },
  });
  expect((hydra as { header?: string }).header).toContain("probro.xyz/v1/catalog");
  expect(probro.translateModel({ id: "hydra-1-flash", kind: "chat" }, context)).toBeUndefined();

  const router = probro.translateModel({
    id: "probro/code-smart",
    kind: "chat",
    name: "ProBro Code Smart",
    description: "Smart router",
    inputModalities: ["text", "image", "pdf", "audio", "video"],
    outputModalities: ["text"],
    contextLength: 1_000_000,
    outputLimit: 8_192,
    reasoning: true,
    tools: true,
    virtual: true,
  }, context)!;
  expect(router.v2).toMatchObject({
    schema: 2,
    name: "ProBro Code Smart",
    open_weights: false,
    release_date: "2026-12-20",
    modalities: { input: ["text", "image", "application/pdf", "audio", "video"], output: ["text"] },
    limit: { context: 1_000_000, output: 8_192 },
  });
  expect(router.v2).not.toHaveProperty("cost");

  const chroma = probro.translateModel({
    id: "chroma",
    kind: "image",
    name: "Chroma",
    description: "Uncensored text-to-image model",
    inputModalities: ["text"],
    outputModalities: ["image"],
    mediaPrice: { values: [0.03111], unit: "image", tiers: [] },
  }, context)!;
  expect(chroma.v2).toMatchObject({
    v2_only: true,
    type: "image",
    name: "Chroma",
    release_date: "2026-12-16",
    cost: { image: { output: { unit: "image", price: 0.03111 } } },
  });
});

test("skips unresolved new models and preserves an existing base link", () => {
  expect(probro.translateModel({ id: "no-such-model-anywhere", kind: "chat", input: 1, output: 2 }, context)).toBeUndefined();
  expect(probro.missingModelID!({ id: "no-such-model-anywhere", kind: "chat" })).toBe("no-such-model-anywhere");
  expect(probro.skippedNotice!(["a", "b"])[0]).toContain("2 ProBro active model(s)");

  const translated = probro.translateModel(
    { id: "legacy-alias", kind: "chat", input: 1.5, output: 3, inputModalities: ["text"] },
    {
      existing: () => undefined,
      authored: (id) => id === "legacy-alias" ? { base_model: "openai/gpt-6.2-sol" } : undefined,
    },
  )!;
  expect(translated.v2).toMatchObject({
    base_model: "openai/gpt-6.2-sol",
    cost: { text: { input: { price: 1.5 }, output: { price: 3 } } },
  });
});
