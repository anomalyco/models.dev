import { resolveModelMetadataBaseModel } from "./openrouter.js";

// These are model identities only. The Cheaper Inference ID, limits and the
// entire quote are always taken from the original /public/models entry.
const labs: Record<string, string> = {
  "z.ai": "zhipuai", moonshot: "moonshotai", "moonshot ai": "moonshotai",
  spacexai: "xai", "mistral ai": "mistral", "liquid ai": "liquid",
  "venice ai": "venice", "sakana ai": "sakana", "reflection ai": "reflection",
  "inclusionai (ant group)": "inclusionai", "thinking machines": "thinkingmachines",
  "thinking machines lab": "thinkingmachines", "inference.net": "inference-net",
  mindai: "mindlab", reka: "rekaai", juice: "magicpath", elorian: "elorian-labs",
};

// Short names used by the same models in providers/vercel/models and
// providers/openrouter/models. Avoid a general suffix rule for dates, speed,
// contributor, encryption or free routes. Those can denote different weights.
const aliases: Record<string, string> = {
  "beam": "reflection/beam-1.0-501b-a23b",
  "beam-contributor": "reflection/beam-1.0-501b-a23b",
  "codestral": "mistral/codestral-latest",
  "command-a-plus": "cohere/command-a-plus-05-2026",
  "deepseek-v3.2-thinking": "deepseek/deepseek-v3.2",
  "deepseek-v4.1-flash-1017-ultrafast": "deepseek/deepseek-v4.1-flash-1017",
  "deepseek-v4.1-flash-1214-ultrafast": "deepseek/deepseek-v4.1-flash-1214",
  "devstral-2-123b": "mistral/devstral-2512",
  "gemini-3-flash": "google/gemini-3-flash-preview",
  "glimpse": "elorian-labs/glimpse-1.0",
  "gpt-5.1-thinking": "openai/gpt-5.1",
  "gpt-5.1-thinking-fast": "openai/gpt-5.1",
  "grok-4.1-fast-non-reasoning": "xai/grok-4.1-fast",
  "grok-4.20-multi-agent": "xai/grok-4.20-multi-agent-0309",
  "grok-4.20-non-reasoning": "xai/grok-4.20-0309-non-reasoning",
  "grok-4.20-reasoning": "xai/grok-4.20-0309-reasoning",
  "hy-mt2-lite": "tencent/hy-mt2-1.8b",
  "hy-mt2-plus": "tencent/hy-mt2-7b",
  "hy-mt2-pro": "tencent/hy-mt2-30b-a3b",
  "llama-3.1-70b": "meta/llama-3.1-70b-instruct",
  "llama-3.1-8b": "meta/llama-3.1-8b-instruct",
  "llama-3.3-70b": "meta/llama-3.3-70b-instruct",
  "llama-4-maverick": "meta/llama-4-maverick-17b-instruct",
  "llama-4-scout": "meta/llama-4-scout-17b-instruct",
  "ministral-8b": "mistral/ministral-8b-instruct-2410",
  "minimax-m3-preview": "minimax/MiniMax-M3",
  "mistral-large-3": "mistral/mistral-large-2512",
  "mistral-medium-3.5": "mistral/mistral-medium-3-5",
  "mistral-small": "mistral/mistral-small-latest",
  "namazu": "sakana/sakana-namazu",
  "nemotron-3.5-lightning-free": "nvidia/nemotron-3.5-lightning",
  "nemotron-3.5-super-vl": "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "nvidia-nemotron-3.5-lightning-30b-a3b": "nvidia/nemotron-3.5-lightning",
  "qwen-3-14b": "alibaba/qwen3-14b",
  "qwen-3-30b": "alibaba/qwen3-30b-a3b",
  "qwen-3-32b": "alibaba/qwen3-32b",
  "qwen3-235b-a22b-2507": "alibaba/qwen3-235b-a22b-instruct-2507",
  "qwen3-coder-30b-a3b": "alibaba/qwen3-coder-30b-a3b-instruct",
  "qwen3-vl-instruct": "alibaba/qwen3-vl-235b-a22b-instruct",

  // https://venice.ai/models lists both encrypted serving of the original
  // model and independent fine-tunes. Keep the latter on their own records.
  "qwen3-coder-turbo": "alibaba/qwen3-coder-480b-a35b-instruct",
  "venice-uncensored-1.2": "cognitivecomputations/dolphin-mistral-24b-venice-edition",
  "venice-uncensored-role-play": "dphnai/24b-3.2-rp-k2-final",
  "e2ee-deepseek-v4-flash": "deepseek/deepseek-v4-flash",
  "e2ee-qwen-2.5-7b-p": "alibaba/qwen2.5-7b-instruct",
  "e2ee-gemma-4-26b-a4b-uncensored-p": "coder3101/gemma-4-26b-a4b-it-heretic",
  "e2ee-qwen3.6-35b-a3b-uncensored-p": "hauhaucs/qwen3.6-35b-a3b-uncensored",
  "deepseek-v4.1-flash-1017-uncensored": "dealignai/deepseek-v4.1-flash-1017-uncensored",
  "deepseek-v4.1-flash-uncensored": "dealignai/deepseek-v4.1-flash-uncensored",
  "glm-4.7-flash-heretic": "olafangensan/glm-4.7-flash-heretic",
  "glm-5.3-flash-uncensored": "dealignai/glm-5.3-flash-uncensored",
  "qwen3.6-plus-uncensored": "venice/qwen3.6-plus-uncensored",
};

// Speed tiers from https://ai-gateway.vercel.sh/v1/models and, for 0731,
// providers/venice/models/deepseek-v4-flash-0731-fast.toml. Models with a
// separate fast lab record such as GPT-6 Astra Fast keep their own ID.
const fastRoutes = new Set([
  "claude-fable-5.2", "claude-opus-4.8", "claude-opus-5", "claude-opus-5.5",
  "deepseek-v4-flash-0731", "deepseek-v4.1-flash-1017", "deepseek-v4.1-flash",
  "gemini-4-neon", "glm-5.2", "glm-5.3", "kimi-k3",
  "gpt-4.1", "gpt-4.1-mini", "gpt-4o", "gpt-4o-mini", "gpt-5.2", "gpt-5.3-codex",
  "gpt-5.4", "gpt-5.4-mini", "gpt-5.5", "gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra",
  "gpt-6-luna", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-astra",
  "gpt-6.2-sol", "gpt-6.3-astra",
]);

export function chatBase(row: { id: string; provider_name: string | null }): string | undefined {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(row.id)) return;
  const id = row.id.toLowerCase();
  if (Object.hasOwn(aliases, id)) return resolveModelMetadataBaseModel(aliases[id]!);

  const name = row.provider_name?.toLowerCase();
  const lab = name && (Object.hasOwn(labs, name) ? labs[name] : name.replaceAll(" ", "-"));
  const slug = id.replace(/^claude-([a-z]+)-(\d+)\.(\d+)/, "claude-$1-$2-$3");
  if (id.endsWith("-fast") && fastRoutes.has(id.slice(0, -5))) {
    const standard = slug.slice(0, -5);
    return (lab && resolveModelMetadataBaseModel(`${lab}/${standard}`)) || resolveModelMetadataBaseModel(standard);
  }
  const base = (lab && resolveModelMetadataBaseModel(`${lab}/${slug}`)) || resolveModelMetadataBaseModel(slug);
  if (!base) return;
  const model = base.split("/").at(-1)?.toLowerCase();
  if (model === slug) return base;
  // OpenRouter's reviewed overrides also cover the pro routing modes on
  // GPT-5.6 and later, and the Muse Ember alias.
  if (id === "muse-ember" || (lab === "openai" && id.endsWith("-pro") && model === slug.slice(0, -4))) return base;
}
