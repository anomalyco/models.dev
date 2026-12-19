import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { SyncProvider } from "../index.js";
import { LabModelV2 } from "../../schema-v2.js";

const url = "https://useunbound.ai/opencode/models.json";
const id = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,159}$/);
const price = z.string().regex(/^\d{1,7}(?:\.\d{1,9})?$/).transform(Number);
const chat = z.object({
  id,
  name: z.string().trim().min(1).max(180).regex(/^[^\x00-\x1f]+$/),
  context_length: z.number().int().positive(),
  max_output_tokens: z.number().int().positive(),
  input_modalities: z.array(z.enum(["text", "image"])).refine((items) => items.includes("text")),
  tools: z.boolean(),
  streaming: z.boolean(),
  reasoning: z.boolean().nullable(),
  pricing: z.object({ input: price, output: price, cached_input: price.nullable() }),
}).refine((m) => m.max_output_tokens <= m.context_length);

type Chat = z.infer<typeof chat>;
type Entry = Chat | { retired: string };

const catalog = z.object({
  schema: z.literal(1),
  currency: z.literal("USD"),
  unit: z.literal("per_1m_tokens"),
  data: z.array(chat).min(1),
  retired: z.array(id),
});

function parseModels(raw: unknown): Entry[] {
  const { data, retired } = catalog.parse(raw);
  const ids = [...data.map((m) => m.id), ...retired];
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate or conflicting Unbound model ID");
  return [...data, ...retired.map((retired) => ({ retired }))];
}

function readLab(root: string, base: string) {
  const raw = Bun.TOML.parse(readFileSync(path.join(root, "models", base + ".toml"), "utf8"));
  const { schema, ...fields } = z.record(z.unknown()).parse(raw);
  if (schema !== 2) throw new Error("Unknown lab model schema");
  return LabModelV2.parse({ ...fields, id: base });
}

// Only auto-add unambiguous lab IDs. New fine-tunes and unknown reasoning controls
// go through the runner's missing-model review instead of copying the nearest model.
function findLab(root: string, model: Chat) {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const matches: string[] = [];
  for (const file of new Bun.Glob("*/*.toml").scanSync({ cwd: path.join(root, "models") })) {
    const base = file.slice(0, -5).replaceAll("\\", "/");
    if (slug(path.basename(base)) === model.id || slug(base) === model.id) matches.push(base);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

// https://useunbound.ai/openapi.json supports reasoning_effort through high.
// Further restrict it to the efforts of the underlying family.
function efforts(id: string) {
  if (id === "deepseek-v4-1-flash-1017-abliterated") return ["high"];
  if (/^(gemini-3-[56]-|deepseek-v4-1-flash-1214-uncensored|muse-wonder)/.test(id)) return ["minimal", "low", "medium", "high"];
  if (/^(deepseek-v4-|kimi-k3-|kimi-k3$|(?:z-ai-)?glm-5-3|aion-labs-aion-3-5|abliteration-)/.test(id)) return ["low", "high"];
  if (/^(openai-gpt-6|gemini-3-1-|gemini-4-carbon|qwen-3-8-(?:max|27b$)|qwen-4-35b-|muse-spark-open|xiaomi-mimo-v2-6-flash-rl)/.test(id)) return ["low", "medium", "high"];
}

export const unbound = {
  id: "unbound",
  name: "Unbound AI",
  modelsDir: "providers/unbound/models",
  inheritPredecessorCapabilities: false,
  // Outages can hide a model. Only explicit, confirmed retirements remove files.
  deleteMissing: false,
  retiredIDs: (entries) => entries.flatMap((e) => "retired" in e ? [e.retired] : []),
  sourceID: (m) => "retired" in m ? undefined : m.id,
  missingModelID: (m) => "retired" in m ? undefined : m.id,
  async fetchModels() {
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: "error" });
    if (!response.ok) throw new Error("Unbound catalog HTTP " + response.status);
    return response.json();
  },
  parseModels,
  translateModel(m, context) {
    if ("retired" in m) return;
    const root = context.catalogRoot ?? ".";
    const current = context.v2?.(m.id);
    const base = current?.base_model ?? findLab(root, m);
    if (typeof base !== "string") return;
    const lab = readLab(root, base);
    if ((lab.type ?? "chat") !== "chat") return;
    const reasons = m.reasoning ?? lab.capabilities.reasoning.supported;
    const effort = efforts(m.id);
    if (!current && reasons && !effort) return;
    const cache = m.pricing.cached_input;
    const inputs = m.input_modalities.includes("image") ? ["text", "image/jpeg", "image/png", "image/webp"] : ["text"];
    const limit = {
      ...(m.context_length !== lab.limit.context && { context: m.context_length }),
      ...(m.max_output_tokens !== lab.limit.output && { output: m.max_output_tokens }),
    };
    const authored = z.object({
      capabilities: z.record(z.unknown()).optional(),
      cost: z.record(z.unknown()).optional(),
    }).passthrough().parse(current ?? {});
    const { capabilities, cost, ...keep } = authored;
    // Clear old overrides if the public value now matches the lab, or a cache rate disappeared.
    for (const key of ["base_model_omit", "name", "modalities", "limit"]) delete keep[key];
    const rest = { ...capabilities };
    for (const key of ["tools", "top_k", "stream_usage", "cache", "reasoning"]) delete rest[key];
    const prior = z.object({ supported: z.literal(true) }).passthrough().safeParse(capabilities?.reasoning);
    const reasoning = reasons
      ? prior.success ? prior.data : { supported: true, ...(effort && { effort }) }
      : { supported: false };
    const v2 = {
      ...keep,
      schema: 2,
      v2_only: true,
      base_model: base,
      ...(lab.limit.input && lab.limit.input > m.context_length && { base_model_omit: ["limit.input"] }),
      ...(m.name !== lab.name && { name: m.name }),
      ...(JSON.stringify(inputs) !== JSON.stringify(lab.modalities.input) && { modalities: { input: inputs, output: ["text"] } }),
      capabilities: {
        ...rest,
        ...(m.tools !== lab.capabilities.tools.supported && { tools: { supported: m.tools } }),
        ...((reasons || lab.capabilities.reasoning.supported) && { reasoning }),
        ...(lab.capabilities.top_k && { top_k: false }),
        stream_usage: m.streaming,
        ...(cache !== null && { cache: { implicit: true } }),
      },
      ...(Object.keys(limit).length && { limit }),
      api: { "chat-completions": reasons ? { compatibility: { reasoning_field: "reasoning_content" } } : {} },
      cost: { ...cost, text: {
        input: { price: m.pricing.input, ...(cache !== null && { cache: { read: cache } }) },
        output: { price: m.pricing.output },
      } },
    };
    return { id: m.id, v2, header: "# " + url + " and https://useunbound.ai/openapi.json\n" };
  },
} satisfies SyncProvider<Entry>;
