import { expect, test } from "bun:test";

import { formatModelV2, patchModelV2 } from "../src/model-file-v2.js";
import { preserveType, type ExistingModel, type SyncedModel } from "../src/sync/index.js";
import {
  buildOpenRouterModel,
  catalogCost,
  imageCost,
  openrouter,
  resolveCanonicalBaseModel,
  resolveMediaBaseModel,
  type OpenRouterModel,
} from "../src/sync/providers/openrouter.js";
import { modelV2ToV1 } from "../src/translate.js";

const noFiles = { existing: () => undefined, authored: () => undefined };

function chatModel(overrides: Partial<OpenRouterModel> = {}): OpenRouterModel {
  return {
    id: "deepseek/deepseek-v4.1-flash-1017:tee",
    name: "DeepSeek: DeepSeek V4.1 Flash 1017 (TEE)",
    created: 1_792_225_624,
    hugging_face_id: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
    knowledge_cutoff: null,
    context_length: 1_048_576,
    architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    pricing: { prompt: "0.0000003", completion: "0.0000012", input_cache_read: "0.000000006" },
    // OpenRouter's placeholder: 90% of the context when the host publishes no output cap.
    top_provider: { context_length: 1_048_576, max_completion_tokens: 943_718 },
    supported_parameters: ["reasoning", "include_reasoning", "structured_outputs", "tools", "tool_choice"],
    ...overrides,
  };
}

function mediaModel(overrides: Partial<OpenRouterModel> = {}): OpenRouterModel {
  return {
    id: "examplelab/voice-9",
    name: "Example Lab: Voice 9",
    created: 1_796_243_905,
    hugging_face_id: null,
    knowledge_cutoff: null,
    context_length: 0,
    architecture: { input_modalities: ["text"], output_modalities: ["speech"] },
    pricing: { prompt: "0", completion: "0.0025" },
    top_provider: { context_length: 0, max_completion_tokens: 0 },
    supported_parameters: [],
    ...overrides,
  };
}

test("a :tee route links to its lab model under its own name and price", () => {
  expect(resolveCanonicalBaseModel("deepseek/deepseek-v4.1-flash-1017:tee")).toBe("deepseek/deepseek-v4.1-flash-1017");
  expect(resolveCanonicalBaseModel("z-ai/glm-5.3-flash:tee")).toBe("zhipuai/glm-5.3-flash");
  // Routers have no lab model, TEE or not.
  expect(resolveCanonicalBaseModel("~deepseek/deepseek-flash-latest:tee")).toBeUndefined();

  const model = buildOpenRouterModel(chatModel(), undefined) as SyncedModel & Record<string, unknown>;
  expect(model).toMatchObject({
    base_model: "deepseek/deepseek-v4.1-flash-1017",
    name: "DeepSeek V4.1 Flash 1017 (TEE)",
    cost: { input: 0.3, output: 1.2, cache_read: 0.006 },
  });
  // The placeholder output limit gives way to the lab's.
  expect((model.limit as { output?: number } | undefined)?.output).not.toBe(943_718);
});

test("a ~ router's free route gets no new file, but an existing one still updates", () => {
  const alias = chatModel({
    id: "~recursive/flint-latest:free",
    name: "Recursive: Flint Latest (free)",
    hugging_face_id: null,
    pricing: { prompt: "0", completion: "0" },
  });
  expect(openrouter.translateModel(alias, noFiles)).toBeUndefined();
  expect(openrouter.sourceID(alias)).toBe(alias.id);
  expect(openrouter.missingModelID(alias)).toBeUndefined();
  expect(openrouter.skippedNotice([alias.id])).toEqual([
    "~recursive/flint-latest:free: routing alias of a free route, so no new file is created",
  ]);

  const existing = { name: "Flint Latest (free)" } as ExistingModel;
  expect(openrouter.translateModel(alias, { existing: () => existing, authored: () => existing })).toMatchObject({ id: alias.id });

  // A real free route and a paid router still get files.
  const free = chatModel({ id: "recursive/flint-v1.1:free", name: "Recursive: Flint 1.1 (free)", pricing: { prompt: "0", completion: "0" } });
  expect(openrouter.translateModel(free, noFiles)).toMatchObject({ id: free.id });
  expect(openrouter.sourceID(free)).toBeUndefined();
  const router = chatModel({ id: "~deepseek/deepseek-flash-latest:tee", hugging_face_id: null });
  expect(openrouter.translateModel(router, noFiles)).toMatchObject({ id: router.id });
});

test("a new media model without a lab file gets a missing-model issue instead of a standalone file", () => {
  const unlinked = mediaModel();
  expect(openrouter.translateModel(unlinked, noFiles)).toBeUndefined();
  expect(openrouter.missingModelID(unlinked)).toBe(unlinked.id);

  // An existing file keeps updating.
  const current = { schema: 2, v2_only: true, type: "speech", name: "Voice 9" };
  expect(openrouter.translateModel(unlinked, { ...noFiles, v2: () => current })).toMatchObject({ id: unlinked.id });

  // With a lab file, a new file links to it.
  const linked = mediaModel({ id: "bytedance-seed/seed-audio-1-0", name: "ByteDance Seed: Seed Audio 1.0" });
  expect(openrouter.missingModelID(linked)).toBeUndefined();
  expect(openrouter.translateModel(linked, noFiles)).toMatchObject({ v2: { base_model: "bytedance-seed/seed-audio-1.0" } });

  // Unavailable media rows are skipped silently, as before.
  expect(openrouter.missingModelID(mediaModel({ pricing: { prompt: "-1", completion: "-1" } }))).toBeUndefined();
});

test("a file that gains a base_model drops its stale type, modalities, tools and reasoning", () => {
  const doc = {
    schema: 2,
    type: "decision",
    name: "Drex Max",
    description: "Decision model for typed evaluation of shared state",
    family: "drex",
    open_weights: false,
    release_date: "2026-10-21",
    modalities: { input: ["text", "image"], output: ["text"] },
    capabilities: {
      tools: { supported: false },
      reasoning: { supported: false },
      structured_output: false,
      temperature: false,
    },
    limit: { context: 262_144, output: 0 },
    api: { systemone: { sdk: { aisdk: "@ai-sdk/typesafe-ai", opencodeai: "@opencode/ai/providers/openrouter/decisions" } } },
    cost: { text: { input: { price: 0.06 }, output: { price: 0 } } },
  };
  const { id: _id, ...before } = modelV2ToV1({ ...doc, id: "nace-ai/drex-max" });
  // The sync's factored file: only what differs from the lab.
  const after = {
    base_model: "nace-ai/drex-max",
    description: doc.description,
    structured_output: false,
    provider: before.provider,
    cost: before.cost,
  };
  const next = patchModelV2(doc, before, after);
  expect(next.type).toBeUndefined();
  expect(next.modalities).toBeUndefined();
  expect(next.capabilities).toEqual({ structured_output: false });
  expect(formatModelV2(next)).toContain('base_model = "nace-ai/drex-max"');

  // A file that already had its base_model keeps its own type and modalities.
  const linkedDoc = { ...doc, base_model: "nace-ai/drex-max" };
  const { id: _linked, ...linkedBefore } = modelV2ToV1({ ...linkedDoc, id: "nace-ai/drex-max" });
  const kept = patchModelV2(linkedDoc, linkedBefore, { ...linkedBefore, ...after });
  expect(kept.type).toBe("decision");
  expect(kept.modalities).toEqual(doc.modalities);

  // The sync no longer re-adds the file's curated type when it gains a base_model.
  const standalone = { type: "decision" } as ExistingModel;
  expect(preserveType({ base_model: "nace-ai/drex-max" } as SyncedModel, standalone).type).toBeUndefined();
  expect(preserveType({ base_model: "nace-ai/drex-max" } as SyncedModel, { ...standalone, base_model: "nace-ai/drex-max" } as ExistingModel).type)
    .toBe("decision");
});

test("a decision file gaining its base_model doesn't keep its old modalities", () => {
  const drex = chatModel({
    id: "nace-ai/drex-max",
    name: "Nace AI: Drex Max",
    hugging_face_id: null,
    context_length: 262_144,
    architecture: { input_modalities: ["text", "image"], output_modalities: ["decisions"] },
    pricing: { prompt: "0.00000006", completion: "0", input_cache_read: "0.00000006" },
    top_provider: { context_length: 262_144, max_completion_tokens: 235_929 },
    supported_parameters: [],
  });
  const v2 = {
    schema: 2,
    type: "decision",
    name: "Drex Max",
    modalities: { input: ["text", "image"], output: ["text"] },
  };
  const authored = { type: "decision", name: "Drex Max", modalities: { input: ["text", "image"], output: ["text"] } } as ExistingModel;
  const translated = openrouter.translateModel(drex, { existing: () => authored, authored: () => authored, v2: () => v2 }) as {
    model: SyncedModel;
  };
  expect(translated.model).toMatchObject({ base_model: "nace-ai/drex-max" });
  expect(translated.model.modalities).toBeUndefined();
});

test("Particle AI routes link to the lab's Particle-1", () => {
  expect(resolveCanonicalBaseModel("particle-ai/particle-1")).toBe("particle-ai/particle-1");
  expect(resolveCanonicalBaseModel("particle-ai/particle-1:free")).toBe("particle-ai/particle-1");
});

test("TNG's R1T2 Chimera route links to the lab file despite the different slug", () => {
  expect(resolveCanonicalBaseModel("tngtech/deepseek-r1t2-chimera")).toBe("tngtech/deepseek-tng-r1t2-chimera");
});

test("Levanto's Sage 2 route links to the lab's levanto-sage-2", () => {
  expect(resolveCanonicalBaseModel("levanto/sage2")).toBe("levanto/levanto-sage-2");
});

test("LangChain's raven-1 routes link to the lab file, free or paid", () => {
  expect(resolveCanonicalBaseModel("langchain/raven-1")).toBe("langchain/raven-1");
  expect(resolveCanonicalBaseModel("langchain/raven-1:free")).toBe("langchain/raven-1");
});

test("Resemble AI speech routes resolve to resemble-ai lab files", () => {
  expect(resolveMediaBaseModel("resembleai/chatterbox-multilingual")).toBe("resemble-ai/chatterbox-multilingual");
  expect(resolveMediaBaseModel("resembleai/chatterbox-turbo")).toBe("resemble-ai/chatterbox-turbo");
});

test("catalogCost maps image_token to cost.image.input and guards against simultaneous image + image_token", () => {
  const savant = chatModel({
    id: "subquadratic/subq-savant-1.5",
    pricing: { prompt: "0.00000005", completion: "0.00000025", image_token: "0.0000001", input_cache_read: "0.000000005" },
  });
  const mapped = catalogCost(savant);
  expect(mapped.image).toEqual({ input: { price: 0.1 } });
  expect(mapped.notices).toEqual([]);

  const snap = chatModel({
    id: "subquadratic/subq-snap-1.3",
    architecture: { input_modalities: ["text", "image"], output_modalities: ["decisions"] },
    pricing: { prompt: "0.00000002", completion: "0", image_token: "0.00000004", input_cache_read: "0.00000002" },
  });
  const mappedSnap = catalogCost(snap);
  expect(mappedSnap.image).toEqual({ input: { price: 0.04 } });
  expect(mappedSnap.notices).toEqual([]);

  // When both image and image_token are set, keep image and surface a notice instead of silently overwriting.
  const both = chatModel({
    id: "example/both-image-fields",
    pricing: { prompt: "0.000001", completion: "0.000002", image: "0.0000003", image_token: "0.0000005" },
  });
  const guarded = catalogCost(both);
  expect(guarded.image).toEqual({ input: { price: 0.3 } });
  expect(guarded.notices).toEqual(["example/both-image-fields: image_token not synced: both image and image_token are set"]);
});

test("imageCost skips unreachable ultra_high_resolution on Seedream 5.5 without ignoring it elsewhere", () => {
  const endpoints = [
    {
      pricing: [
        { billable: "output_image", unit: "image", cost_usd: 0.02 },
        { billable: "output_image", unit: "image", cost_usd: 0.035, variant: "high_resolution" },
        { billable: "output_image", unit: "image", cost_usd: 0.079, variant: "ultra_high_resolution" },
        { billable: "input_image", unit: "image", cost_usd: 0.008 },
      ],
    },
  ];
  const seedream = mediaModel({
    id: "bytedance-seed/seedream-5-5",
    architecture: { input_modalities: ["text", "image"], output_modalities: ["image"] },
    pricing: { prompt: "0", completion: "0" },
    image_endpoints: endpoints,
  });
  expect(imageCost(seedream)).toEqual({
    image: {
      input: { unit: "image", price: 0.008 },
      output: {
        unit: "image",
        price: 0.02,
        overrides: [{ when: { resolution: { equals: "2K" } }, price: 0.035 }],
      },
    },
  });

  // Unmapped ultra_high_resolution on another model still causes imageCost to return undefined.
  const other = mediaModel({
    id: "bytedance-seed/seedream-5-0-pro",
    architecture: { input_modalities: ["text", "image"], output_modalities: ["image"] },
    pricing: { prompt: "0", completion: "0" },
    image_endpoints: endpoints,
  });
  expect(imageCost(other)).toBeUndefined();
});
