import { z } from "zod";

import { AuthoredModelV2, InputModalityV2, LabModelV2, ModelFamilyV2, type ReasoningSupportV2 } from "../../schema-v2.js";
import type { SyncProvider } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";
import { rawLabModel, resolveModelMetadataBaseModel } from "./openrouter.js";

const API_ENDPOINT = "https://mixlayer.ai/_openrouter/v2/models";

const CatalogLimit = z.object({ value: z.number().int().positive(), unit: z.string() });
const Price = z.object({
  type: z.string(),
  unit: z.string(),
  cost_usd: z.string().regex(/^\d+(?:\.\d+)?$/),
});
const CatalogModality = z.object({
  type: z.string(),
  supported_inputs: z.object({ max_context_length: CatalogLimit.optional() }).optional(),
  supported_parameters: z.record(z.unknown()).optional(),
  max_length: CatalogLimit.optional(),
  pricing: z.array(Price).optional(),
});
const MixlayerModel = z.object({
  id: z.string().min(1),
  is_free: z.boolean().optional(),
  input_modalities: z.array(CatalogModality),
  output_modalities: z.array(CatalogModality),
});
const MixlayerResponse = z.object({
  data: z.array(MixlayerModel).min(1, "Mixlayer returned an empty catalog"),
}).refine(
  ({ data }) => new Set(data.map(({ id }) => id.toLowerCase())).size === data.length,
  "Mixlayer returned duplicate model IDs",
);

type MixlayerModel = z.infer<typeof MixlayerModel>;

// Mixlayer-wide capabilities not described by the OpenRouter catalog:
// https://docs.mixlayer.com/api-reference/inference-ap-is/chat-completions/chat-completions
// https://docs.mixlayer.com/api-reference/inference-ap-is/responses/responses
const HOST_CAPABILITIES = {
  store: true,
  stream_usage: true,
  // The Responses gateway echoes prompt_cache_key but does not use it for caching.
  prompt_cache_key: false,
};

// https://docs.mixlayer.com/vision (the 8-media-part limit is shared across images and PDFs).
const MEDIA_LIMIT = { max_bytes: 20 * 1024 * 1024, max_per_request: 8 };
const REQUEST_BYTES = 160 * 1024 * 1024;

// https://docs.mixlayer.com/server-side-tools ($0.007 per search, up to 10 results).
const WEB_SEARCH_PRICE = 7;

// Only the distinct native effort levels count. Qwen 3.5 and 3.6 have binary thinking.
// https://docs.mixlayer.com/reasoning
function documentedReasoning(base: string): ReasoningSupportV2 | undefined {
  // Mixlayer enforces reasoning.max_tokens in its serving runtime, independently
  // of the native model effort (including DeepSeek V4.1 and GLM 5.3). Both APIs
  // require a positive integer, and the cap is separate from the total output limit.
  // https://docs.mixlayer.com/reasoning#limiting-reasoning-tokens
  // https://docs.mixlayer.com/api-reference/inference-ap-is/chat-completions/chat-completions
  // https://docs.mixlayer.com/api-reference/inference-ap-is/responses/responses
  const budget = { min: 1 };
  if (/^alibaba\/qwen3\.[56]-/.test(base)) return { supported: true, toggle: true, default: { type: "toggle", value: true }, budget };
  // The public Qwen 3.X guide is stale for 3.8. Mixlayer gateway qwen38.rs
  // normalizes none/low/medium/xhigh (default xhigh), with high/max aliases.
  if (base === "alibaba/qwen3.8-27b") return { supported: true, effort: ["none", "low", "medium", "xhigh"], default: { type: "effort", value: "xhigh" }, budget };
  if (/^alibaba\/qwen4-/.test(base)) return { supported: true, effort: ["none", "low", "high", "xhigh"], default: { type: "effort", value: "high" }, budget };
  if (base === "deepseek/deepseek-v4.1-flash") return { supported: true, effort: ["none", "low", "high", "max"], default: { type: "effort", value: "high" }, budget };
  if (base === "zhipuai/glm-5.3") return { supported: true, effort: ["low", "high", "max"], default: { type: "effort", value: "max" }, budget };
}

// The feed quotes USD per token; catalog costs are USD per million tokens.
function tokenPrice(modality: z.infer<typeof CatalogModality>, type: string) {
  const price = modality.pricing?.find((item) => item.type === type && item.unit === "token");
  if (price === undefined) return undefined;
  const amount = Math.round(Number(price.cost_usd) * 1e15) / 1e9;
  if (!Number.isFinite(amount)) throw new Error("Mixlayer returned an invalid token price");
  return amount;
}

function hostInputs(model: MixlayerModel) {
  return [...new Set(model.input_modalities.flatMap(({ type }) => {
    // The gateway accepts PDFs as media input on image-capable models.
    if (type === "image") return ["image/jpeg", "image/png", "image/webp", "application/pdf"];
    return [InputModalityV2.parse(type === "pdf" ? "application/pdf" : type)];
  }))];
}

/** Sync the public Mixlayer generation catalog without requiring an API key. */
export const mixlayer = {
  id: "mixlayer",
  name: "Mixlayer",
  modelsDir: "providers/mixlayer/models",
  async fetchModels() {
    const response = await fetch(API_ENDPOINT);
    if (!response.ok) throw new Error(`Mixlayer catalog request failed: ${response.status} ${response.statusText}`);
    return response.json();
  },
  parseModels(raw) {
    return MixlayerResponse.parse(raw).data;
  },
  sourceID: (model) => model.id,
  missingModelID: (model) => model.id,
  translateModel(model, context) {
    const input = model.input_modalities.find(({ type }) => type === "text");
    const output = model.output_modalities.find(({ type }) => type === "text");
    if (input === undefined || output === undefined || model.output_modalities.length !== 1) return undefined;

    const { schema: _schema, ...doc } = context.v2?.(model.id) ?? {};
    const { id: _id, ...current } = AuthoredModelV2.parse({ ...doc, id: model.id });
    const base = current.base_model ?? resolveModelMetadataBaseModel(model.id.replace(/-free$/, ""));
    const rawLab = base === undefined ? undefined : rawLabModel(base);
    if (base === undefined || rawLab === undefined) return undefined;
    const { schema: _labSchema, ...labDoc } = rawLab;
    const lab = LabModelV2.parse({ ...labDoc, id: base });

    const contextLength = input.supported_inputs?.max_context_length;
    const outputLength = output.max_length;
    const contextLimit = contextLength?.unit === "token" ? contextLength.value : undefined;
    const outputLimit = outputLength?.unit === "token" ? outputLength.value : undefined;
    const prompt = tokenPrice(input, "prompt") ?? (model.is_free ? 0 : undefined);
    const completion = tokenPrice(output, "completion") ?? (model.is_free ? 0 : undefined);
    const cached = tokenPrice(input, "cached_prompt");
    if (contextLimit === undefined || outputLimit === undefined || prompt === undefined || completion === undefined) {
      throw new Error(`Mixlayer model ${model.id} is missing a text price or limit`);
    }

    const params = output.supported_parameters;
    if (params === undefined) throw new Error(`Mixlayer model ${model.id} is missing supported parameters`);
    const reasons = "reasoning" in params || lab.capabilities.reasoning.supported;
    const reasoning = reasons
      ? documentedReasoning(base) ?? current.capabilities?.reasoning
      : undefined;
    if (reasons && reasoning?.supported !== true) {
      throw new MissingReasoningOptionsError(model.id, "Mixlayer lists no reasoning controls for this model; author them before syncing");
    }

    const modalities = { input: hostInputs(model), output: ["text"] };
    const sameInputs = modalities.input.length === lab.modalities.input.length
      && modalities.input.every((kind) => lab.modalities.input.includes(kind));
    const limit = { ...current.limit,
      context: contextLimit === lab.limit.context ? undefined : contextLimit,
      // Some rows advertise an output cap greater than the host's context.
      output: Math.min(outputLimit, contextLimit) === lab.limit.output ? undefined : Math.min(outputLimit, contextLimit),
      request_bytes: current.limit?.request_bytes ?? REQUEST_BYTES,
      image: modalities.input.some((kind) => kind.startsWith("image/"))
        ? { ...MEDIA_LIMIT, ...current.limit?.image } : undefined,
      pdf: modalities.input.includes("application/pdf")
        ? { ...MEDIA_LIMIT, max_pages: 20, ...current.limit?.pdf } : undefined,
    };
    const inputLimit = current.limit?.input ?? lab.limit.input;
    if (inputLimit !== undefined && inputLimit > contextLimit) limit.input = contextLimit;
    const cache = { ...current.cost?.text?.input?.cache, read: cached };
    const supportsTools = "tools" in params;
    // Both APIs enforce strict function schemas; only Responses supports tool_choice.
    // https://docs.mixlayer.com/tool-calling
    const tools = supportsTools
      ? { ...current.capabilities?.tools, supported: true, strict: true, choice: undefined }
      : lab.capabilities.tools.supported ? { supported: false } : undefined;
    const api: NonNullable<AuthoredModelV2["api"]> = current.api ?? {
      "chat-completions": reasoning?.supported ? { compatibility: { reasoning_field: "reasoning_content" } } : {},
      responses: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/responses" } },
    };
    const responses = api.responses;
    if (supportsTools && responses !== undefined) {
      api.responses = {
        ...responses,
        capabilities: {
          ...responses.capabilities,
          tools: { ...responses.capabilities?.tools, choice: ["auto", "none"] },
        },
      };
    }

    const { id: _parsedID, ...next } = AuthoredModelV2.parse({
      ...current,
      id: model.id,
      base_model: base,
      name: current.name ?? (model.is_free ? `${lab.name} (Free)` : undefined),
      family: current.family ?? (model.is_free ? ModelFamilyV2.safeParse(`${lab.family}-free`).data : undefined),
      modalities: sameInputs && lab.modalities.output.length === 1 && lab.modalities.output[0] === "text" ? undefined : modalities,
      capabilities: {
        ...HOST_CAPABILITIES,
        ...current.capabilities,
        reasoning,
        tools,
        structured_output: "structured_outputs" in params,
        // The request schema supports top_k even though the feed does not list it.
        top_k: current.capabilities?.top_k ?? (lab.capabilities.top_k ? undefined : true),
        cache: cached === undefined ? current.capabilities?.cache : current.capabilities?.cache || { implicit: true },
      },
      limit,
      api,
      cost: {
        ...current.cost,
        web_search: supportsTools ? { ...current.cost?.web_search, price: WEB_SEARCH_PRICE } : current.cost?.web_search,
        text: {
          ...current.cost?.text,
          input: {
            ...current.cost?.text?.input,
            price: prompt,
            cache: Object.values(cache).some((value) => value !== undefined) ? cache : undefined,
          },
          output: { ...current.cost?.text?.output, price: completion },
        },
      },
    });
    return {
      id: model.id,
      header: "# Catalog: https://mixlayer.ai/_openrouter/v2/models\n# Reasoning: https://docs.mixlayer.com/reasoning (thinking = true|false for Qwen 3.5/3.6; reasoning.max_tokens is the budget)\n# Vision formats and limits: https://docs.mixlayer.com/vision\n# Tools: https://docs.mixlayer.com/tool-calling\n# Web search pricing: https://docs.mixlayer.com/server-side-tools\n# Store and streaming usage: https://docs.mixlayer.com/api-reference/inference-ap-is/inference-apis",
      v2: { schema: 2, ...next },
    };
  },
} satisfies SyncProvider<MixlayerModel>;
