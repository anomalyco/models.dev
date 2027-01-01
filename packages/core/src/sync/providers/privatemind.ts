import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import type { SyncProvider, SyncedV2Model } from "../index.js";
import { MissingReasoningOptionsError } from "../missing-reasoning-options.js";

const API_ENDPOINT = "https://api.privatemind.com/v1/models";
const REASONING_DOCS = "https://docs.privatemind.com/chat-completions.html#reasoning-effort";
const catalogRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

// The listing has no video flag, so video stays only on deployments where a live video_url request returned 200.
const VIDEO_PROBED = new Set(["qwen3-8-27b-nvfp4"]);
// These return HTTP 400 "cannot identify image file" on every deployment.
const UNDECODED = new Set(["image/heic", "image/heif"]);
const EFFORT_ORDER = ["none", "low", "medium", "high", "max"];
const SAMPLING = ["temperature", "top_p", "top_k"];

export const PrivateMindModel = z.object({
  id: z.string().min(1),
  model_type: z.string().nullish(),
  open_weights: z.boolean().nullish(),
  context_length: z.number().int().positive().nullish(),
  max_tokens: z.number().int().positive().nullish(),
  supported_parameters: z.array(z.string()).default([]),
  capabilities: z.object({
    tools: z.boolean().optional(),
    response_format: z.boolean().optional(),
    image_input: z.boolean().optional(),
    reasoning_effort: z.boolean().optional(),
    reasoning_effort_levels: z.array(z.string()).optional(),
    reasoning_effort_default: z.string().optional(),
    reasoning_mandatory: z.boolean().optional(),
  }).passthrough().default({}),
}).passthrough();

export const PrivateMindResponse = z.object({
  data: z.array(PrivateMindModel).min(1, "PrivateMind returned an empty model list"),
}).passthrough();

const OutputCaps = z.object({
  data: z.array(z.object({ id: z.string(), max_tokens: z.number().nullish() }).passthrough()),
}).passthrough();

export type PrivateMindModel = z.infer<typeof PrivateMindModel>;
type Doc = Record<string, any>;

async function list(fetcher: typeof fetch, headers: Record<string, string>) {
  const response = await fetcher(`${API_ENDPOINT}?limit=1000`, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`PrivateMind model list request failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

// With the Messages API version header the same path answers in that format, the only one with max_tokens.
export async function fetchPrivateMindModels(fetcher: typeof fetch = fetch) {
  const [models, caps] = await Promise.all([list(fetcher, {}), list(fetcher, { "anthropic-version": "2023-06-01" })]);
  const outputs = new Map(OutputCaps.parse(caps).data.map((model) => [model.id, model.max_tokens]));
  return {
    data: PrivateMindResponse.parse(models).data.map((model) => ({ ...model, max_tokens: outputs.get(model.id) })),
  };
}

function kindOf(format: string) {
  return format === "application/pdf" ? "pdf" : format.split("/")[0]!;
}

function onlyDeltas(values: Doc, lab: Doc = {}) {
  return Object.fromEntries(Object.entries(values).filter(
    ([key, value]) => value !== undefined && JSON.stringify(value) !== JSON.stringify(lab[key]),
  ));
}

export function reasoningControls(model: PrivateMindModel, lab?: Doc): { controls?: Doc; header: string[] } {
  const caps = model.capabilities;
  if (!model.supported_parameters.includes("reasoning")) {
    return { controls: lab?.supported === true ? { supported: true } : undefined, header: [] };
  }
  const named = (level: string) => (level === "off" ? "none" : level);
  const effort = [...new Set((caps.reasoning_effort_levels ?? []).map(named))]
    .sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  const unknown = effort.filter((level) => !EFFORT_ORDER.includes(level));
  if (unknown.length > 0) {
    throw new MissingReasoningOptionsError(model.id, `unknown reasoning_effort level: ${unknown.join(", ")}`);
  }
  if (effort.length === 0) {
    if (caps.reasoning_effort === true && caps.reasoning_mandatory !== true) {
      throw new MissingReasoningOptionsError(model.id, "the listing offers reasoning_effort with no levels");
    }
    return { controls: { supported: true }, header: [] };
  }
  const fallback = caps.reasoning_effort_default === undefined ? undefined : named(caps.reasoning_effort_default);
  const standard = fallback !== undefined && effort.includes(fallback) ? fallback : undefined;
  return {
    controls: {
      supported: true,
      ...(standard === undefined ? {} : { default: { type: "effort", value: standard } }),
      effort,
    },
    header: [
      `Effort: reasoning_effort = ${effort.join("|")}${standard === undefined ? "" : ` (default ${standard})`}; `
      + (effort.includes("none")
        ? '"none" turns thinking off, and the host takes "off" for it too.'
        : "thinking cannot be turned off."),
      REASONING_DOCS,
    ],
  };
}

// The public listing carries no price, so files are authored by hand and cost, cache and base_model are never touched.
export const privatemind = {
  id: "privatemind",
  name: "PrivateMind",
  modelsDir: "providers/privatemind/models",
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: false,
  authoritativeHeaders: true,
  fetchModels: () => fetchPrivateMindModels(),
  parseModels(raw) {
    return PrivateMindResponse.parse(raw).data.filter(
      (model) => (model.model_type === "chat" || model.model_type === "vision-chat") && model.open_weights === true,
    );
  },
  sourceID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [
      `PrivateMind chat models with no catalog file, not created because the public listing carries no price: ${
        ids.join(", ")
      }`,
    ];
  },
  missingNotice(paths, models) {
    const listed = new Set(models.map((model) => `${model.id}.toml`));
    const gone = paths.filter((file) => !listed.has(file));
    return gone.length === 0 ? [] : [
      `PrivateMind no longer lists ${gone.join(", ")}; kept, because a deployment also leaves the listing while it is`
      + " moved. Remove retired models by hand.",
    ];
  },
  translateModel(model, context): SyncedV2Model | undefined {
    const previous = context.v2?.(model.id) as Doc | undefined;
    if (previous === undefined) return undefined;
    if (model.context_length == null) throw new Error("the listing gives no context_length");
    const lab = Bun.TOML.parse(readFileSync(
      path.join(context.catalogRoot ?? catalogRoot, "models", `${previous.base_model}.toml`),
      "utf8",
    )) as Doc;
    const reasoning = reasoningControls(model, lab.capabilities?.reasoning);
    const labInput: string[] = lab.modalities?.input ?? ["text"];
    const input = labInput.filter((format) => {
      const kind = kindOf(format);
      return kind === "text"
        || (kind === "image" && model.capabilities.image_input === true && !UNDECODED.has(format))
        || (kind === "video" && VIDEO_PROBED.has(model.id));
    });
    const kept = new Set(input.map(kindOf));
    const refused = [...new Set(
      labInput.filter((format) => !input.includes(format))
        .map((format) => (kept.has(kindOf(format)) ? format : kindOf(format))),
    )];
    const { tools, reasoning: _r, structured_output: _s, temperature: _t, top_p: _p, top_k: _k, ...authored } =
      (previous.capabilities ?? {}) as Doc;
    const output = model.max_tokens ?? previous.limit?.output;
    const { context: _context, output: _output, ...limits } = (previous.limit ?? {}) as Doc;
    const v2: Doc = {
      ...previous,
      modalities: refused.length === 0 ? undefined : { input, output: lab.modalities?.output ?? ["text"] },
      capabilities: onlyDeltas({
        tools: { ...tools, supported: model.capabilities.tools === true },
        reasoning: reasoning.controls,
        structured_output: model.capabilities.response_format === true ? true : undefined,
        ...Object.fromEntries(SAMPLING.map((key) => [key, model.supported_parameters.includes(key)])),
        ...authored,
      }, lab.capabilities),
      limit: onlyDeltas({
        context: model.context_length,
        output: output === undefined ? undefined : Math.min(output, model.context_length),
        ...limits,
      }, lab.limit),
    };
    for (const table of ["modalities", "capabilities", "limit"]) {
      if (v2[table] === undefined || Object.keys(v2[table]).length === 0) delete v2[table];
    }
    const header = [
      ...reasoning.header,
      ...(refused.length === 0 ? [] : [`Input left out for this deployment: ${refused.join(", ")}.`]),
    ];
    return { id: model.id, v2, header: header.map((line) => `# ${line}\n`).join("") };
  },
} satisfies SyncProvider<PrivateMindModel>;
