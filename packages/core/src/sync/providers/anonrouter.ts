import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import { AuthoredModelV2, type CostWhenV2 } from "../../schema-v2.js";
import type { SyncProvider } from "../index.js";
import { modelMetadata } from "./openrouter.js";

const API_ENDPOINT = "https://api.anonrouter.ai/v1/models";
const PUBLIC_ENDPOINT = "https://control.anonrouter.ai/v1/catalog/models";
const Price = z.number().finite().nonnegative().nullable();
const ModelID = z.string().min(1).refine(
  (id) => /^[A-Za-z0-9~][A-Za-z0-9_.:~/-]*$/.test(id)
    && id.split("/").every((part) => part !== "" && part !== ".." && part !== "."),
  "AnonRouter model ID must be a relative catalog path",
);

const PriceTier = z.object({
  above_input_tokens: z.number().int().nonnegative(),
  input_usd_per_million_tokens: Price,
  output_usd_per_million_tokens: Price,
  cache_read_usd_per_million_tokens: Price.optional(),
  cache_write_usd_per_million_tokens: Price.optional(),
  applies_to: z.literal("whole_request"),
  in_effect: z.boolean(),
}).passthrough();

const Pricing = z.object({
  input_usd_per_million_tokens: Price,
  output_usd_per_million_tokens: Price,
  unit_usd: Price,
  long_context_tiers: z.array(PriceTier).optional(),
}).passthrough().refine((pricing) => {
  const active = (pricing.long_context_tiers ?? []).filter((tier) => tier.in_effect);
  return new Set(active.map((tier) => tier.above_input_tokens)).size === active.length;
}, "AnonRouter returned duplicate active context thresholds");

const Effort = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "default"]);
const SourceCapabilities = z.object({
  tools: z.boolean(),
  vision: z.boolean(),
  reasoning: z.object({
    supported: z.boolean(),
    effort_configurable: z.boolean(),
    supported_efforts: z.array(Effort),
    can_disable: z.boolean(),
  }).passthrough(),
}).passthrough();

export const AnonRouterModel = z.object({
  id: ModelID,
  canonical_slug: ModelID.optional(),
  model_type: z.enum(["text", "embedding", "image", "tts"]),
  context_window: z.number().int().positive(),
  max_output_tokens: z.number().int().nonnegative().nullable(),
  pricing: Pricing,
  provider_routes: z.array(z.object({
    callable: z.boolean(),
    privacy_class: z.string(),
    context_window: z.number().int().positive(),
    max_output_tokens: z.number().int().nonnegative().nullable(),
    pricing: Pricing,
  }).passthrough()).optional(),
}).passthrough();

export const AnonRouterResponse = z.object({
  object: z.literal("list"),
  data: z.array(AnonRouterModel).min(1, "AnonRouter returned an empty catalog"),
}).passthrough();

const PublicModel = z.object({ id: ModelID, callable: z.boolean() }).passthrough();
export const AnonRouterPublicResponse = z.object({
  models: z.array(PublicModel).min(1, "AnonRouter returned an empty public catalog"),
  routers: z.array(z.object({ id: ModelID }).passthrough()).default([]),
  stale: z.boolean().optional(),
}).passthrough();

type AuthenticatedModel = z.infer<typeof AnonRouterModel>;
export type AnonRouterSourceModel =
  | { id: string; source: "authenticated"; row: AuthenticatedModel }
  | { id: string; source: "public"; stale: boolean };

// Validate through the full authored schema, including its cross-field refinements.
const ModelFile = z.object({ schema: z.literal(2) }).passthrough().transform(({ schema, ...fields }) => {
  const { id: _id, ...model } = AuthoredModelV2.parse({ ...fields, id: "anonrouter-sync" });
  return { schema, ...model };
});

export const anonrouter = {
  id: "anonrouter",
  name: "AnonRouter",
  modelsDir: "providers/anonrouter/models",
  trackMissingModels: true,
  inheritPredecessorCapabilities: false,
  deleteMissing: false,
  fetchModels: fetchAnonRouterModels,
  parseModels: parseAnonRouterModels,
  sourceID(model) {
    return model.id;
  },
  missingModelID(model) {
    // The public fallback can be stale and cannot establish identity or prices.
    return model.source === "authenticated" ? model.id : undefined;
  },
  sourceNotices(models) {
    if (models[0]?.source !== "public") return [];
    return [
      "AnonRouter public inventory is discovery-only. Set ANONROUTER_API_KEY to update default-route prices and limits; public preferred routes can differ from API defaults.",
      ...(models[0].stale ? ["AnonRouter's public inventory reports stale source data; existing models are retained."] : []),
    ];
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [
      `AnonRouter IDs awaiting authored model metadata and API verification: ${ids.join(", ")}`,
    ];
  },
  missingNotice(paths) {
    return paths.length === 0 ? [] : [
      `AnonRouter entries absent from this inventory are retained for lifecycle review: ${paths.join(", ")}`,
    ];
  },
  translateModel(model, context) {
    const current = context.v2?.(model.id);
    if (current === undefined) {
      if (model.source !== "authenticated") return undefined;
      return createAnonRouterModel(model.row, context.catalogRoot);
    }
    if (model.source === "authenticated" && model.id.startsWith("~")) {
      const target = model.row.canonical_slug;
      const reviewedTarget = target === undefined ? undefined : context.v2?.(target);
      if (reviewedTarget?.base_model === undefined || reviewedTarget.base_model !== current.base_model) {
        return {
          id: model.id,
          v2: current,
          notices: [`AnonRouter alias ${model.id} now targets ${target ?? "an unreported model"}; retaining its reviewed definition until the new target is authored.`],
        };
      }
    }
    return {
      id: model.id,
      v2: model.source === "public" ? current : updateAnonRouterModel(model.row, current),
    };
  },
} satisfies SyncProvider<AnonRouterSourceModel>;

/** Only exact canonical IDs (and explicit lab-prefix aliases) may create files. */
export function createAnonRouterModel(model: AuthenticatedModel, catalogRoot = ".") {
  if (model.model_type !== "text" || model.id.startsWith("~") || model.id.startsWith("anonrouter/")) return undefined;
  const [lab, ...parts] = model.id.split("/");
  const canonicalLab = ({ "mistralai": "mistral", "z-ai": "zhipuai", "x-ai": "xai",
    "qwen": "alibaba", "thinking-machines": "thinkingmachines", "bytedance": "bytedance-seed" } as Record<string, string>)[lab!] ?? lab!;
  const baseID = `${canonicalLab}/${parts.join("/")}`;
  const file = path.join(catalogRoot, "models", `${baseID}.toml`);
  if (parts.length === 0 || !exactFile(path.join(catalogRoot, "models"), [canonicalLab, ...parts.slice(0, -1), `${parts.at(-1)}.toml`])) return undefined;
  const base = Bun.TOML.parse(readFileSync(file, "utf8")) as {
    type?: string; capabilities: { reasoning: { supported: boolean }; tools: { supported: boolean } };
    modalities: { input: string[]; output: string[] };
  };
  if (base.type !== undefined && base.type !== "chat") return undefined;
  const routes = model.provider_routes?.filter((route) => route.callable && route.privacy_class !== "e2ee");
  if (routes?.length === 0) return undefined;
  const records = (routes ?? [model]).map((route) => SourceCapabilities.safeParse(route.capabilities));
  if (records.some((record) => !record.success)) return undefined;
  const caps = records.flatMap((record) => record.success ? [record.data] : []);
  const supported = caps.some((cap) => cap.reasoning.supported);
  // Conflicting lab/host support claims need authored evidence, not an automatic override.
  if (supported !== base.capabilities.reasoning.supported) return undefined;
  const reasoning: Record<string, unknown> = { supported };
  if (supported) {
    const nativeFile = path.join(catalogRoot, "providers", canonicalLab, "models", `${parts.join("/")}.toml`);
    if (!existsSync(nativeFile)) return undefined;
    const native = (Bun.TOML.parse(readFileSync(nativeFile, "utf8")) as {
      capabilities?: { reasoning?: { supported?: boolean; effort?: string[]; toggle?: boolean; budget?: unknown } };
    }).capabilities?.reasoning;
    if (native?.supported !== true || native.budget !== undefined) return undefined;
    const efforts = [...new Set(caps.flatMap((cap) => cap.reasoning.supported && cap.reasoning.effort_configurable
      ? cap.reasoning.supported_efforts.filter((effort) => effort !== "none") : []))];
    const off = caps.some((cap) => cap.reasoning.supported && cap.reasoning.can_disable);
    if (efforts.some((effort) => !native.effort?.includes(effort))) return undefined;
    if (off && native.toggle !== true && !native.effort?.includes("none")) return undefined;
    if (efforts.length > 0) reasoning.effort = Effort.options.filter((effort) => (off && effort === "none") || efforts.some((value) => value === effort));
    else if (native.effort?.length || (native.toggle && !off)) return undefined;
    else if (off) reasoning.toggle = true;
  }
  const tools = caps.some((cap) => cap.tools);
  const vision = caps.some((cap) => cap.vision);
  // The host accepts these four image types and rejects PDF, audio and video parts: https://docs.anonrouter.ai/compatibility
  const modalities = { input: base.modalities.input.filter((mime) => mime === "text"
    || (vision && ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime))), output: ["text"] };
  if (!modalities.input.includes("text") || !base.modalities.output.includes("text")) return undefined;
  const doc: Record<string, unknown> = {
    schema: 2, base_model: baseID,
    capabilities: { reasoning, ...(tools !== base.capabilities.tools.supported ? { tools: { supported: tools } } : {}) },
    // The catalog does not say whether a route returns "reasoning" or "reasoning_content", so no field is claimed.
    api: { "chat-completions": {} },
    ...(!sameModalities(modalities, base.modalities) ? { modalities } : {}),
  };
  return {
    id: model.id,
    v2: updateAnonRouterModel(model, doc),
    notices: undefined,
    header: `# Source: https://api.anonrouter.ai/v1/models, id ${model.id}.\n`
      + "# Prices and limits are for the default route; other routes can differ. https://docs.anonrouter.ai/models\n"
      + (Array.isArray(reasoning.effort) ? `# Effort: reasoning_effort = ${reasoning.effort.join("|")}. https://docs.anonrouter.ai/reasoning\n` : "")
      + (reasoning.toggle ? "# Toggle: reasoning_effort = none (off) | low (on). https://docs.anonrouter.ai/reasoning\n" : ""),
  };
}

function sameModalities(left: { input: string[]; output: string[] }, right: { input: string[]; output: string[] }) {
  return ["input", "output"].every((key) => {
    const side = key as "input" | "output";
    return left[side].length === right[side].length && left[side].every((mime) => right[side].includes(mime));
  });
}

function exactFile(root: string, parts: string[]) {
  let current = root;
  for (const part of parts) {
    if (!existsSync(current) || !readdirSync(current).includes(part)) return false;
    current = path.join(current, part);
  }
  return true;
}

export async function fetchAnonRouterModels(fetcher: typeof fetch = fetch, apiKey = process.env.ANONROUTER_API_KEY) {
  const authenticated = Boolean(apiKey?.trim());
  const response = await fetcher(authenticated ? API_ENDPOINT : PUBLIC_ENDPOINT, {
    signal: AbortSignal.timeout(30_000),
    ...(authenticated ? { headers: { Authorization: `Bearer ${apiKey!.trim()}` } } : {}),
  });
  if (!response.ok) throw new Error(`AnonRouter catalog request failed: ${response.status} ${response.statusText}`);
  return { source: authenticated ? "authenticated" : "public", payload: await response.json() };
}

export function parseAnonRouterModels(raw: unknown): AnonRouterSourceModel[] {
  const envelope = z.object({ source: z.enum(["authenticated", "public"]), payload: z.unknown() }).parse(raw);
  let rows: AnonRouterSourceModel[];
  if (envelope.source === "authenticated") {
    rows = AnonRouterResponse.parse(envelope.payload).data.map((row) => ({ id: row.id, source: "authenticated", row }));
  } else {
    const catalog = AnonRouterPublicResponse.parse(envelope.payload);
    assertUniqueIDs([...catalog.models, ...catalog.routers]);
    rows = [...catalog.models.filter((model) => model.callable), ...catalog.routers]
      .map((row) => ({ id: row.id, source: "public", stale: catalog.stale === true }));
  }
  assertUniqueIDs(rows);
  if (rows.length === 0) throw new Error("AnonRouter returned no callable models");
  return rows;
}

function assertUniqueIDs(rows: { id: string }[]) {
  const ids = rows.map((row) => row.id.toLowerCase());
  if (new Set(ids).size !== ids.length) throw new Error("AnonRouter returned duplicate model IDs");
}

/** Update prices and serving limits while retaining reviewed APIs, capabilities and limit caps. */
export function updateAnonRouterModel(model: AuthenticatedModel, current: Record<string, unknown>): Record<string, unknown> {
  const next = ModelFile.parse(current);
  // Plaintext APIs exclude E2EE routes before choosing the default provider.
  const route = model.id.startsWith("anonrouter/") || model.provider_routes === undefined
    ? model : model.provider_routes.find((route) => route.callable && route.privacy_class !== "e2ee");
  if (route === undefined) return current;
  if (model.model_type === "text" || model.model_type === "embedding") {
    const base = typeof current.base_model === "string" ? modelMetadata(current.base_model) : undefined;
    const baseLimit = base?.limit as { context?: number; input?: number; output?: number } | undefined;
    const limits = { ...next.limit };
    const authoredContext = next.limit?.context;
    const reviewedContext = authoredContext !== undefined && authoredContext > 0 ? authoredContext : baseLimit?.context;
    const context = reviewedContext !== undefined && reviewedContext > 0
      ? Math.min(route.context_window, reviewedContext) : route.context_window;
    const authoredOutput = next.limit?.output;
    const reviewedOutput = authoredOutput !== undefined && authoredOutput > 0 ? authoredOutput : baseLimit?.output;
    let output = route.max_output_tokens;
    if (reviewedOutput !== undefined && reviewedOutput > 0) {
      output = output !== null && output > 0 ? Math.min(output, reviewedOutput) : reviewedOutput;
    }
    const updates = {
      context,
      ...(model.model_type === "text" && output !== null && output > 0
        ? { output: Math.min(output, context) } : {}),
    };
    for (const key of ["context", "output"] as const) {
      const value = updates[key];
      if (value === undefined) continue;
      if (baseLimit?.[key] === value) delete limits[key];
      else limits[key] = value;
    }
    // An input limit above the context is invalid: cap an authored one, and drop an inherited one.
    const omitted = next.base_model_omit ?? [];
    if (limits.input !== undefined) limits.input = Math.min(limits.input, context);
    else if (baseLimit?.input !== undefined && baseLimit.input > context
      && !omitted.includes("limit") && !omitted.includes("limit.input")) {
      next.base_model_omit = [...omitted, "limit.input"];
    }
    if (Object.keys(limits).length > 0) next.limit = limits;
    else delete next.limit;
    for (const direction of ["input", "output"] as const) {
      if (direction === "output" && model.model_type === "embedding") continue;
      const price = direction === "input" ? route.pricing.input_usd_per_million_tokens : route.pricing.output_usd_per_million_tokens;
      if (price === null) {
        if (next.cost?.text !== undefined) delete next.cost.text[direction];
        continue;
      }
      next.cost ??= {};
      next.cost.text ??= {};
      next.cost.text[direction] = { ...next.cost.text[direction], price };
      const prior = next.cost.text[direction].overrides ?? [];
      const preserved = prior.filter((tier) => !isContextTier(tier.when));
      const tiers = (route.pricing.long_context_tiers ?? [])
        .filter((tier) => tier.in_effect)
        .sort((a, b) => a.above_input_tokens - b.above_input_tokens)
        .flatMap((tier) => {
          const tierPrice = direction === "input" ? tier.input_usd_per_million_tokens : tier.output_usd_per_million_tokens;
          if (tierPrice === null) return [];
          const cache = direction === "input" ? {
            ...(tier.cache_read_usd_per_million_tokens != null ? { read: tier.cache_read_usd_per_million_tokens } : {}),
            ...(tier.cache_write_usd_per_million_tokens != null ? { write: tier.cache_write_usd_per_million_tokens } : {}),
          } : {};
          return [{ when: { context: { gt: tier.above_input_tokens } }, price: tierPrice,
            ...(Object.keys(cache).length > 0 ? { cache } : {}) }];
        });
      if (preserved.length + tiers.length > 0) next.cost.text[direction].overrides = [...preserved, ...tiers];
      else delete next.cost.text[direction].overrides;
    }
    if (next.cost?.text !== undefined && Object.keys(next.cost.text).length === 0) delete next.cost.text;
  } else {
    const kind = model.model_type === "image" ? "image" : "text";
    const direction = model.model_type === "image" ? "output" : "input";
    if (route.pricing.unit_usd === null) {
      if (next.cost?.[kind] !== undefined) {
        delete next.cost[kind]![direction];
        if (Object.keys(next.cost[kind]!).length === 0) delete next.cost[kind];
      }
    } else {
      next.cost ??= {};
      next.cost[kind] ??= {};
      next.cost[kind]![direction] = {
        ...next.cost[kind]![direction],
        unit: model.model_type === "image" ? "image" : "character",
        // unit_usd is USD per 1M characters for tts and USD per image for image, the same units
        // models.dev uses, so it is copied without conversion.
        price: route.pricing.unit_usd,
      };
    }
  }
  if (next.cost !== undefined && Object.keys(next.cost).length === 0) delete next.cost;
  // A newly inserted limit must use the same key order on the first and subsequent runs.
  return ModelFile.parse(next);
}

function isContextTier(when: CostWhenV2) {
  return when != null && Object.keys(when).length === 1 && when.context !== undefined;
}
