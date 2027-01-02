import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import type { SyncProvider, SyncedModel } from "../index.js";
import type { NebiusFlavor } from "./nebius.js";

type Context = Parameters<SyncProvider<NebiusFlavor>["translateModel"]>[1];

// The public feed advertises reasoning, but does not enumerate supported effort
// levels. Never infer them from a name or the gateway's full set of values.
const Effort = z.object({
  supported: z.literal(true),
  effort: z.array(z.string()).nonempty(),
}).strict();
const Peer = z.object({
  base_model: z.string().regex(/^[\w-]+\/[\w-][\w.-]*$/),
  base_model_omit: z.never().optional(),
  status: z.literal("stable").optional(),
  capabilities: z.object({
    reasoning: Effort,
    structured_output: z.literal(true),
    cache: z.unknown().optional(),
  }).strict(),
  modalities: z.object({ input: z.array(z.string()) }).optional(),
  limit: z.object({ input: z.number().optional(), output: z.number().optional() }).optional(),
  api: z.object({
    "chat-completions": z.object({
      compatibility: z.object({ reasoning_field: z.literal("reasoning_content") }).strict().optional(),
    }).strict(),
    responses: z.object({ sdk: z.record(z.string()) }).strict(),
  }).strict(),
});
const Lab = z.object({
  name: z.string(),
  type: z.literal("chat").optional(),
  modalities: z.object({ input: z.array(z.string()), output: z.tuple([z.literal("text")]) }),
  capabilities: z.object({
    reasoning: z.object({ supported: z.literal(true) }),
    tools: z.object({ supported: z.literal(true) }),
  }),
  limit: z.object({ context: z.number(), input: z.number().optional(), output: z.number() }),
});

function read(root: string, file: string) {
  const location = path.join(root, file);
  return existsSync(location) ? Bun.TOML.parse(readFileSync(location, "utf8")) : undefined;
}

// Only follow an exact sibling or the previous minor version on this same host.
// For a version change, require independent confirmation in the new model's
// first-party entry. Other launches keep the normal missing-model issue.
export function onboardNebius(flavor: NebiusFlavor, context: Context) {
  const id = flavor.model_id;
  if (!/^[\w-]+\/[\w-][\w.-]*$/.test(id) || flavor.catalog_status !== "active") return;
  if (flavor.external_provider !== false || flavor.deprecated !== false) return;
  const length = flavor.max_model_len;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length <= 0) return;
  const tags = new Set(Array.isArray(flavor.use_cases) ? flavor.use_cases : []);
  if (!["text", "function_calling", "reasoning", "responses_api"].every((tag) => tags.has(tag))) return;
  if (["video", "audio", "document", "pdf"].some((tag) => tags.has(tag))) return;
  if (flavor.model_type !== (tags.has("image") ? "image2text" : "text2text")) return;

  const fast = id.endsWith("-fast");
  const minor = /^(.+\d\.)([1-9]\d{0,2})$/.exec(id);
  const previous = fast ? id.slice(0, -5) : minor && `${minor[1]}${Number(minor[2]) - 1}`;
  if (!previous) return;
  const result = Peer.safeParse(context.v2?.(previous));
  if (!result.success) return;
  const peer = result.data;
  const [lab, priorSlug] = peer.base_model.split("/");
  if (!lab) return;
  if (priorSlug !== previous.split("/")[1]!.toLowerCase()) return;
  const root = context.catalogRoot ?? ".";
  const slug = id.split("/")[1]!.toLowerCase();
  const base = fast ? peer.base_model : `${lab}/${slug}`;
  if (fast && existsSync(path.join(root, "models", lab, `${slug}.toml`))) return;
  if (!fast) {
    const native = read(root, `providers/${lab}/models/${slug}.toml`);
    const confirmed = z.object({
      base_model: z.literal(base),
      capabilities: z.object({ reasoning: Effort.extend({ default: z.unknown().optional() }), structured_output: z.literal(true) }),
    }).safeParse(native);
    if (!confirmed.success || !isDeepStrictEqual(confirmed.data.capabilities.reasoning.effort, peer.capabilities.reasoning.effort)) return;
  }

  const parsed = Lab.safeParse(read(root, `models/${base}.toml`));
  if (!parsed.success) return;
  const model = parsed.data;
  if (model.limit.output > length || (model.limit.input ?? 0) > length) return;
  // Never broaden a same-model sibling's restrictions. A new version uses its
  // own lab limits rather than its predecessor's output cap.
  if (fast && (peer.limit?.input !== undefined || (peer.limit?.output ?? Infinity) < model.limit.output)) return;
  const input = model.modalities.input.filter((type) =>
    type === "text" || (tags.has("image") && (type === "image" || type.startsWith("image/")))
  );
  if (!input.includes("text") || (tags.has("image") && input.length < 2)) return;
  if (fast && peer.modalities && !isDeepStrictEqual(input, peer.modalities.input)) return;
  const cached = flavor.input_cached_price_per_million_tokens;
  const authored = context.authored(previous);
  if (!authored?.reasoning_options) return;
  const restrictInput = input.length !== model.modalities.input.length;
  return {
    id,
    header: [
      `# Source: https://tokenfactory.nebius.com/api/public/models_info (${id}, prices, context and input types).`,
      `# Reasoning and APIs follow providers/nebius/models/${previous}.toml.`,
      ...(fast ? [] : [`# Effort levels also match providers/${lab}/models/${slug}.toml.`]),
      "",
    ].join("\n"),
    model: {
      id,
      base_model: base,
      ...(fast ? { name: `${model.name} (fast)` } : {}),
      ...(restrictInput ? {
        attachment: tags.has("image"),
        modalities: { input: tags.has("image") ? ["text", "image"] : ["text"], output: ["text"] },
      } : {}),
      reasoning: true,
      reasoning_options: authored.reasoning_options,
      interleaved: authored.interleaved,
      structured_output: true,
      ...(length === model.limit.context ? {} : { limit: { context: length } }),
      cost: {
        input: flavor.input_price_per_million_tokens,
        output: flavor.output_price_per_million_tokens,
        ...(cached == null ? {} : { cache_read: cached }),
      },
    } as SyncedModel,
    v2Set: {
      api: peer.api,
      ...(restrictInput ? { "modalities.input": input } : {}),
    },
    notices: [`Review \`${id}\` against \`${previous}\` for host-specific reasoning and API support. Prices and context come from the new flavor.`],
  };
}
