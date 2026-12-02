import { z } from "zod";

import type { SyncProvider, SyncedFullModel } from "../index.js";
import { factorBaseModel } from "./openrouter.js";

const MODELS_URL = "https://api.ppio.com/openai/v1/models";
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
const Route = z.object({
  id: z.string().min(1),
  status: z.union([z.literal(1), z.literal(3), z.literal(4)]),
  model_type: z.string().min(1),
  endpoints: z.array(z.string()),
});
const ChatModel = Route.extend({
  context_size: z.number().int().positive(),
  max_output_tokens: z.number().int().positive().optional(),
}).refine((row) => row.max_output_tokens === undefined || row.max_output_tokens <= row.context_size,
  "PPIO output limit exceeds its context window");

function servesChat(row: z.infer<typeof Route>) {
  return row.status === 1 && row.model_type === "chat" && row.endpoints.includes("chat/completions");
}

export const ppio = {
  id: "ppio",
  name: "PPIO",
  modelsDir: "providers/ppio/models",
  skipCreates: true,
  async fetchModels(fetcher: Fetcher = fetch) {
    const response = await fetcher(MODELS_URL);
    if (!response.ok) throw new Error(`PPIO model list returned HTTP ${response.status}`);
    return response.json();
  },
  parseModels(raw) {
    const { data } = z.object({ data: z.array(Route.passthrough()).min(1) }).parse(raw);
    if (new Set(data.map((row) => row.id.toLowerCase())).size !== data.length) {
      throw new Error("PPIO returned duplicate model IDs");
    }
    return data.filter(servesChat).map((row) => ChatModel.parse(row));
  },
  async deleteMissing(id: string, fetcher: Fetcher = fetch) {
    const response = await fetcher(`${MODELS_URL}/${id.split("/").map(encodeURIComponent).join("/")}`);
    if (response.status === 404) {
      // A generic gateway 404 is not evidence that PPIO retired this model.
      z.object({ reason: z.literal("MODEL_NOT_FOUND") }).parse(await response.json());
      return true;
    }
    if (!response.ok) throw new Error(`PPIO model lookup for ${id} returned HTTP ${response.status}`);
    const row = Route.parse(await response.json());
    if (row.id !== id) throw new Error(`PPIO returned ${row.id} when looking up ${id}`);
    return !servesChat(row);
  },
  sourceID: (row) => row.id,
  skippedNotice: (ids) => ids.length ? [`PPIO models awaiting curation: ${ids.join(", ")}`] : [],
  translateModel(row, context) {
    const authored = context.authored(row.id);
    const current = context.existing(row.id);
    if (!authored || !current) return undefined;

    // The optional output cap is not a new limit when the source omits it.
    const output = row.max_output_tokens ?? current.limit?.output;
    const limit = {
      context: row.context_size,
      input: current.limit?.input,
      output: output === undefined ? undefined : Math.min(output, row.context_size),
    };
    if (authored.base_model === undefined) {
      if (limit.input !== undefined) limit.input = Math.min(limit.input, limit.context);
      return { id: row.id, model: { ...authored, limit } as SyncedFullModel };
    }
    const { limit: _previous, ...rest } = authored;
    return {
      id: row.id,
      model: { ...rest, ...factorBaseModel(authored.base_model, { limit }, limit, authored.base_model_omit) },
    };
  },
} satisfies SyncProvider<z.infer<typeof ChatModel>>;
