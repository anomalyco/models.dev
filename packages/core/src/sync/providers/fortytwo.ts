import { z } from "zod";

import type { SyncProvider, SyncedModel } from "../index.js";

const endpoint = "https://platform.fortytwo.network/api/v1/public/catalog/models";
const price = z.string().regex(/^\d+(\.\d+)?$/).transform(Number).pipe(z.number().finite().nonnegative());
const model = z.object({
  id: z.string().regex(/^[\w-][\w.-]*\/[\w-][\w.:-]*$/),
  context_token_limit: z.number().int().positive().safe(),
  output_token_limit: z.number().int().positive().safe(),
  // Top-level prices can reflect temporary promotions.
  standard_prices: z.object({
    input_usd_per_million: price,
    cached_input_usd_per_million: price,
    output_usd_per_million: price,
  }),
  capabilities: z.object({
    reasoning: z.boolean(),
    function_calling: z.boolean(),
    structured_outputs: z.boolean(),
    input_modalities: z.array(z.enum(["text", "image"])).refine((values) => values.includes("text")),
    output_modalities: z.tuple([z.literal("text")]),
    image_mime_types: z.array(z.enum(["image/jpeg", "image/png", "image/webp"])),
  }),
}).refine((m) => m.output_token_limit <= m.context_token_limit, "Output exceeds context")
  .refine((m) => !m.capabilities.input_modalities.includes("image") || m.capabilities.image_mime_types.length > 0,
    "Missing image formats");

type FortytwoModel = z.infer<typeof model> & { alias?: boolean };

// https://docs.fortytwo.network/docs/models: the retired ID routes to Qwen4
// until 2027-01-23 12:00 UTC. Never create the alias or open an issue for it.
const alias = "qwen/qwen3.8-27b";
const successor = "qwen/qwen4-35b-a3b";

export function parseFortytwoModels(raw: unknown, now = Date.now()): FortytwoModel[] {
  const { models } = z.object({ models: z.array(model).min(1) }).parse(raw);
  const ids = new Set(models.map((row) => row.id.toLowerCase()));
  if (ids.size !== models.length) throw new Error("Duplicate Fortytwo model ID");
  const rows: FortytwoModel[] = models.filter(({ id, standard_prices }) =>
    !id.endsWith(":free") && Object.values(standard_prices).some((value) => value > 0)
  );
  const target = rows.find((row) => row.id === successor);
  if (target && !ids.has(alias) && now < Date.parse("2027-01-23T12:00:00Z")) {
    rows.push({ ...target, id: alias, alias: true });
  }
  return rows;
}

export const fortytwo = {
  id: "fortytwo",
  name: "Fortytwo",
  modelsDir: "providers/fortytwo/models",
  skipCreates: true,
  deleteMissing: false,
  sourceID(row) {
    return row.alias ? undefined : row.id;
  },
  missingNotice(paths) {
    return paths.map((file) => `Fortytwo no longer lists ${file}. Check routing before deprecating or removing it.`);
  },
  async fetchModels() {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Fortytwo catalog request failed: ${response.status}`);
    return response.json();
  },
  parseModels: parseFortytwoModels,
  translateModel(row, context) {
    const authored = context.authored(row.id);
    const existing = context.existing(row.id);
    if (!authored || !existing) return undefined;
    const { id: _id, ...preserved } = authored;
    const { standard_prices: prices, capabilities: caps } = row;
    const images = caps.input_modalities.includes("image");
    const input = images ? ["text", ...Array.from(new Set(caps.image_mime_types)).sort()] : ["text"];
    // Keep inherited fields implicit when the resolved lab value already matches.
    const limit = { ...authored.limit };
    if (row.context_token_limit !== existing.limit?.context) limit.context = row.context_token_limit;
    if (row.output_token_limit !== existing.limit?.output) limit.output = row.output_token_limit;
    return {
      id: row.id,
      model: {
        ...preserved,
        ...(Object.keys(limit).length ? { limit } : {}),
        cost: {
          ...authored.cost,
          input: prices.input_usd_per_million,
          cache_read: prices.cached_input_usd_per_million,
          output: prices.output_usd_per_million,
        },
        ...(caps.function_calling !== existing.tool_call ? { tool_call: caps.function_calling } : {}),
        ...(caps.reasoning !== existing.reasoning ? { reasoning: caps.reasoning } : {}),
        structured_output: caps.structured_outputs,
        attachment: images,
        modalities: { input: images ? ["text", "image"] : ["text"], output: ["text"] },
      } as SyncedModel,
      v2Set: { "modalities.input": input },
    };
  },
} satisfies SyncProvider<FortytwoModel>;
