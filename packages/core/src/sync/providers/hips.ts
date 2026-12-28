import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import type { SyncProvider, SyncedV2Model } from "../index.js";

export const HIPS_ENDPOINT = "https://hips.com/api/models";
const catalogRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

// HIPS model IDs and their lab files. A live open-weight chat model missing here is reported as missing.
const baseModels: Record<string, string> = {
  "deepseek-v4-pro": "deepseek/deepseek-v4-pro",
  "deepseek-v4-pro-0813": "deepseek/deepseek-v4-pro-0813",
  "deepseek-v4.1-flash": "deepseek/deepseek-v4.1-flash",
  "deepseek-v4.1-flash-1017": "deepseek/deepseek-v4.1-flash-1017",
  "deepseek-v4.1-flash-1214": "deepseek/deepseek-v4.1-flash-1214",
  "devstral-small-2-24b-instruct-2512": "mistral/devstral-small-2",
  "gemma-4-31b-it": "google/gemma-4-31b-it",
  "gemma-4-e4b-it-8b": "google/gemma-4-E4B-it",
  "glm-5.3": "zhipuai/glm-5.3",
  "glm-5.4": "zhipuai/glm-5.4",
  "gpt-oss-120b": "openai/gpt-oss-120b",
  "gpt-oss-20b": "openai/gpt-oss-20b",
  "granite-4.2-8b": "ibm/granite-4.2-8b",
  "kimi-k3.1-pro": "moonshotai/kimi-k3.1-pro",
  "mimo-v2.6-pro": "xiaomi/mimo-v2.6-pro",
  "ministral-3-14b-instruct-2512": "mistral/ministral-3-14b-instruct-2512",
  "ministral-3-8b-instruct-2512": "mistral/ministral-3-8b-instruct-2512",
  "muse-glimmer-30b": "meta/muse-glimmer-30b",
  "north-mini-code-1.0-30b": "cohere/north-mini-code-1-0",
  "nvidia-nemotron-3-nano-30b-a3b": "nvidia/nemotron-3-nano-30b-a3b",
  "nvidia-nemotron-3.5-lightning-30b-a3b": "nvidia/nemotron-3.5-lightning",
  "qwen3-30b-a3b-instruct-2507": "alibaba/qwen3-30b-a3b-instruct-2507",
  "qwen3.5-9b": "alibaba/qwen3.5-9b",
  "qwen3.6-35b-a3b": "alibaba/qwen3.6-35b-a3b",
  "qwen3.8-27b": "alibaba/qwen3.8-27b",
};

// Image types HIPS's chat completions accept.
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];

const HipsCatalog = z.object({
  data: z.object({
    models: z.array(z.object({
      id: z.string().min(1),
      type: z.string(),
      status: z.string(),
      license: z.object({ id: z.string() }).nullish(),
      tags: z.array(z.string()).nullish(),
      modalities: z.object({ input: z.array(z.string()) }).nullish(),
      limits: z.object({
        context_tokens: z.number().int().positive().nullish(),
        max_output_tokens: z.number().int().positive().nullish(),
      }).nullish(),
      pools: z.array(z.object({ pool: z.string().nullish(), supported_parameters: z.array(z.string()).nullish() })).nullish(),
      tool_calls: z.object({ state: z.string() }).nullish(),
      reasoning_effort: z.enum(["levels", "on_off", "own"]).nullish(),
      reasoning_levels: z.array(z.string()).nullish(),
    })).min(1),
    prices: z.array(z.object({
      model: z.string().nullish(),
      kind: z.string(),
      pool: z.string().nullish(),
      plan: z.string().nullish(),
      batch: z.boolean().nullish(),
      scheduled: z.boolean().nullish(),
      amount_micros: z.number().nonnegative(),
    })).min(1),
  }),
});

type CatalogModel = z.infer<typeof HipsCatalog>["data"]["models"][number];
export type HipsModel = CatalogModel & { price: { input?: number; output?: number; cached?: number } };

// Live open-weight chat models. Proprietary models and models tagged nsfw are not listed.
function listed(model: CatalogModel) {
  return model.type === "language"
    && model.status === "live"
    && model.license?.id !== "proprietary"
    && !model.tags?.includes("nsfw");
}

export function parseHipsModels(raw: unknown): HipsModel[] {
  const { models, prices } = HipsCatalog.parse(raw).data;
  if (models.filter(listed).length < 10) {
    throw new Error("HIPS returned an undersized catalog; refusing to delete models from a truncated response");
  }
  // Amounts are micro-dollars per million tokens. The price listed is the Certified pool's.
  const certified = new Map(
    prices
      .filter((price) => price.pool === "certified" && !price.batch && !price.plan && !price.scheduled)
      .map((price) => [`${price.model} ${price.kind}`, price.amount_micros / 1_000_000]),
  );
  return models.map((model) => ({
    ...model,
    price: {
      input: certified.get(`${model.id} language_input`),
      output: certified.get(`${model.id} language_output`),
      cached: certified.get(`${model.id} language_input_cached`),
    },
  }));
}

function reasoningControls(model: HipsModel) {
  if (model.reasoning_effort === "levels") return { supported: true, effort: model.reasoning_levels ?? [] };
  if (model.reasoning_effort === "on_off") return { supported: true, toggle: true };
  return { supported: model.reasoning_effort === "own" };
}

function labDocument(baseModel: string, root: string) {
  return Bun.TOML.parse(readFileSync(path.join(root, "models", `${baseModel}.toml`), "utf8")) as Record<string, any>;
}

export async function fetchHipsModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(HIPS_ENDPOINT, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`HIPS catalog request failed: ${response.status}`);
  return response.json();
}

export const hips = {
  id: "hips",
  name: "HIPS",
  modelsDir: "providers/hips/models",
  inheritPredecessorCapabilities: false,
  authoritativeHeaders: true,
  fetchModels: fetchHipsModels,
  parseModels: parseHipsModels,
  missingModelID(model: HipsModel) {
    return listed(model) && !baseModels[model.id] ? model.id : undefined;
  },
  translateModel(model: HipsModel, context): SyncedV2Model | undefined {
    const base_model = baseModels[model.id];
    const certified = model.pools?.find((pool) => pool.pool === "certified");
    const { input, output, cached } = model.price;
    if (!listed(model) || !base_model || !certified || input === undefined || output === undefined) return undefined;

    const lab = labDocument(base_model, context.catalogRoot ?? catalogRoot);
    const reasoning = reasoningControls(model);
    const contextTokens = model.limits?.context_tokens;
    const outputTokens = model.limits?.max_output_tokens;
    if (!contextTokens || !outputTokens) throw new Error(`HIPS model ${model.id} has no limits`);

    const capabilities: Record<string, unknown> = {
      tools: { supported: model.tool_calls?.state === "validated" },
      reasoning,
      structured_output: certified.supported_parameters?.includes("response_format") || undefined,
      cache: cached === undefined ? undefined : { implicit: true },
    };
    for (const [key, value] of Object.entries(capabilities)) {
      if (Bun.deepEquals(value, lab.capabilities?.[key], true)) delete capabilities[key];
    }

    const limit: Record<string, number> = { context: contextTokens, output: Math.min(outputTokens, contextTokens) };
    for (const [key, value] of Object.entries(limit)) {
      if (lab.limit?.[key] === value) delete limit[key];
    }

    const labImages = IMAGE_TYPES.filter((type) => lab.modalities?.input?.includes(type));
    const modalities = {
      input: model.modalities?.input.includes("image")
        ? ["text", ...(labImages.length ? labImages : IMAGE_TYPES)]
        : ["text"],
      output: ["text"],
    };

    const header = [
      `# Sync: ${HIPS_ENDPOINT}; prices are USD per million tokens (Certified pool).`,
      reasoning.effort && `# Effort: top-level reasoning_effort=${reasoning.effort.join("|")}; side channel: reasoning_content.`,
      reasoning.toggle && `# Toggle: reasoning_effort = "none" turns thinking off; side channel: reasoning_content.`,
    ].filter(Boolean).join("\n");

    const v2 = {
      schema: 2,
      base_model,
      capabilities,
      limit: Object.keys(limit).length ? limit : undefined,
      modalities: Bun.deepEquals(modalities, lab.modalities, true) ? undefined : modalities,
      api: reasoning.supported
        ? { "chat-completions": { compatibility: { reasoning_field: "reasoning_content" } } }
        : undefined,
      cost: {
        text: {
          input: { price: input, cache: cached === undefined ? undefined : { read: cached } },
          output: { price: output },
        },
      },
    };
    // Drop the undefined keys, which TOML cannot hold.
    return { id: model.id, v2: JSON.parse(JSON.stringify(v2)), header: `${header}\n` };
  },
} satisfies SyncProvider<HipsModel>;
