import { z } from "zod";
import { readFileSync } from "node:fs";
import path from "node:path";

import { ReasoningEffortV2, ReasoningEffortV2Values } from "../../schema-v2.js";
import type { SyncProvider } from "../index.js";

const endpoint = "https://api.voracompute.com/v1/models";
const catalogRoot = path.join(import.meta.dirname, "../../../../..");
const id = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/i);
const count = z.number().int().positive();
// The catalog names the no-reasoning level "off". The API also accepts "none", the name used here.
const effort = z.preprocess(value => value === "off" ? "none" : value, ReasoningEffortV2);
const model = z.object({
  id,
  type: z.string(),
  deployment: z.string(),
  invitation_required: z.boolean(),
});
const catalog = z.object({
  object: z.literal("list"),
  data: z.array(model.passthrough()).nonempty(),
  replaced_models: z.record(id, z.object({ status: z.string() })).optional(),
});
const live = model.extend({
  context_window: count,
  max_output_tokens: count,
  modalities: z.array(z.enum(["text", "image"])).nonempty(),
  reasoning: z.object({
    supported: z.literal(true),
    control: z.literal("effort"),
    supported_efforts: z.array(effort).nonempty()
      .transform(values => ReasoningEffortV2Values.filter(value => values.includes(value))),
    default_effort: effort,
  }),
  pricing: z.object({ type: z.literal("subscription"), input_per_m_tokens: z.literal(0), output_per_m_tokens: z.literal(0) }),
}).refine(m => m.max_output_tokens <= m.context_window && m.modalities.includes("text") &&
  m.reasoning.supported_efforts.includes(m.reasoning.default_effort), "Inconsistent Vora model limits or reasoning default");

type Source = z.infer<typeof live> | { id: string; retired: true };

// Missing entries may reflect a partial response. Retire only explicit replacements or retirements.
export function parseVoraModels(raw: unknown): Source[] {
  const { data, replaced_models } = catalog.parse(raw);
  const ids = new Set(data.map(m => m.id));
  if (ids.size !== data.length) throw new Error("Duplicate Vora model ID");
  const current = data.filter(m => m.type === "chat" && m.deployment === "live" && !m.invitation_required).map(m => live.parse(m));
  if (!current.length) throw new Error("No public live Vora chat models");
  const retired = Object.entries(replaced_models ?? {})
    .filter(([key, m]) => !ids.has(key) && ["replaced", "retired"].includes(m.status))
    .map(([id]) => ({ id, retired: true as const }));
  return [...current, ...retired];
}

const authored = z.object({
  base_model: z.string(),
  limit: z.object({}).passthrough(),
  modalities: z.object({ input: z.array(z.string()) }).passthrough(),
  capabilities: z.object({ reasoning: z.object({}).passthrough() }).passthrough(),
}).passthrough();

function labContext(baseModel: string, root: string) {
  const lab = Bun.TOML.parse(readFileSync(path.join(root, "models", `${baseModel}.toml`), "utf8")) as { limit?: { context?: number } };
  return lab.limit?.context;
}

export const vora = {
  id: "vora",
  name: "Vora Compute",
  modelsDir: "providers/vora/models",
  skipCreates: true,
  deleteMissing: false,
  sourceID: m => "retired" in m ? undefined : m.id,
  retiredIDs: models => models.flatMap(m => "retired" in m ? [m.id] : []),
  async fetchModels() {
    const response = await fetch(endpoint);
    if (!response.ok) throw new Error("Vora catalog returned HTTP " + response.status);
    return response.json();
  },
  parseModels: parseVoraModels,
  translateModel(m, context) {
    if ("retired" in m) return undefined;
    const existing = context.v2?.(m.id);
    if (!existing) return undefined;
    const v2 = authored.parse(existing);
    // The catalog exposes image support but not the exact MIME types accepted by this endpoint.
    const images = v2.modalities.input.filter(t => t.startsWith("image/"));
    if (m.modalities.includes("image") && !images.length) throw new Error("Verify Vora image MIME types before enabling image input");
    v2.modalities.input = m.modalities.includes("image") ? ["text", ...images] : ["text"];
    // Files are override-only: a context equal to the lab's stays inherited.
    if (m.context_window === labContext(v2.base_model, context.catalogRoot ?? catalogRoot)) delete v2.limit.context;
    else v2.limit.context = m.context_window;
    v2.limit.output = m.max_output_tokens;
    v2.capabilities.reasoning.effort = m.reasoning.supported_efforts;
    v2.capabilities.reasoning.default = { type: "effort", value: m.reasoning.default_effort };
    return { id: m.id, v2 };
  },
} satisfies SyncProvider<Source>;
