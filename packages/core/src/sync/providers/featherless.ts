import { z } from "zod";

import type { SyncProvider, SyncedModel } from "../index.js";

// Public, paginated catalog (no key): GET /v1/models?page=N returns { data: [...] } until an empty page.
const endpoint = "https://api.featherless.ai/v1/models";
const maxPages = 200;

const model = z.object({
  id: z.string().regex(/^[\w-][\w.-]*\/[\w-][\w.-]*$/),
  context_length: z.number().int().positive().safe().optional(),
  max_completion_tokens: z.number().int().positive().safe().optional(),
  pricing: z.object({
    // USD per million tokens. The string fields `prompt` / `completion` carry the same prices per token.
    input: z.number().finite().nonnegative(),
    output: z.number().finite().nonnegative(),
  }).passthrough(),
}).passthrough();

type FeatherlessModel = z.infer<typeof model>;

export function parseFeatherlessModels(raw: unknown): FeatherlessModel[] {
  const pages = z.array(z.object({ data: z.array(z.unknown()) })).min(1).parse(raw);
  const rows: FeatherlessModel[] = [];
  for (const page of pages) {
    for (const item of page.data) {
      // Speech and embedding rows carry no context_length; the catalog here only holds text models.
      const parsed = model.safeParse(item);
      if (parsed.success && parsed.data.context_length) rows.push(parsed.data);
    }
  }
  if (rows.length === 0) throw new Error("Empty Featherless catalog");
  const ids = new Set(rows.map((row) => row.id.toLowerCase()));
  if (ids.size !== rows.length) throw new Error("Duplicate Featherless model ID");
  return rows;
}

export const featherless = {
  id: "featherless",
  name: "Featherless",
  modelsDir: "providers/featherless/models",
  // The catalog serves ~1,400 Hugging Face models, most of them fine-tunes with no lab entry.
  // Only update files that already exist; new listings are added by hand with their lab reference.
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  sourceID() {
    return undefined;
  },
  missingNotice(paths) {
    return paths.map((file) => `Featherless no longer lists ${file}. Check availability before removing it.`);
  },
  async fetchModels() {
    const pages: unknown[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const response = await fetch(`${endpoint}?page=${page}`, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`Featherless catalog request failed: ${response.status}`);
      const body = (await response.json()) as { data?: unknown[] };
      if (!Array.isArray(body.data) || body.data.length === 0) return pages;
      pages.push(body);
    }
    throw new Error(`Featherless catalog exceeded ${maxPages} pages`);
  },
  parseModels: parseFeatherlessModels,
  translateModel(row, context) {
    const authored = context.authored(row.id);
    const existing = context.existing(row.id);
    if (!authored || !existing) return undefined;
    const { id: _id, ...preserved } = authored;
    // Sync prices and limits only. The catalog's tool_use / image_input flags under-report
    // (live-tested), so tools, modalities and reasoning controls stay hand-authored.
    const context_length = row.context_length!;
    const limit = { ...authored.limit };
    if (context_length !== existing.limit?.context) limit.context = context_length;
    let output = row.max_completion_tokens ?? existing.limit?.output;
    if (output !== undefined && output > context_length) output = context_length;
    if (output !== undefined && output !== existing.limit?.output) limit.output = output;
    if (limit.input !== undefined && limit.input > context_length) limit.input = context_length;
    return {
      id: row.id,
      model: {
        ...preserved,
        ...(Object.keys(limit).length ? { limit } : {}),
        cost: { ...authored.cost, input: row.pricing.input, output: row.pricing.output },
      } as SyncedModel,
    };
  },
} satisfies SyncProvider<FeatherlessModel>;
