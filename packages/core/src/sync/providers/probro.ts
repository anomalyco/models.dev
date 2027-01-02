import { z } from "zod";

import { exactInputTypes, mimeKind } from "../mime.js";
import type { ExistingModel, SyncProvider, SyncedV2Model } from "../index.js";
import { rawLabModel, resolveModelMetadataBaseModel } from "./openrouter.js";

// ProBro publishes its active routes, retail USD prices and model cards without authentication.
const CATALOG_ENDPOINT = "https://probro.xyz/v1/catalog";
const OPENCODE_ENDPOINT = "https://probro.xyz/opencode/start?format=json&provider=probro";
const ACCESSED = "2027-01-01";
const HOST_OUTPUT_CAP = 8_192;
const TOKEN_RATE = /^\s*(?:0|[1-9]\d*)(?:\.\d+)?\s*\/\s*(?:0|[1-9]\d*)(?:\.\d+)?\s*$/;
const NUMBER = /^\s*(?:0|[1-9]\d*)(?:\.\d+)?\s*$/;
const SUPPORTED_KINDS = ["chat", "image", "video", "tts", "asr", "embedding", "decision"] as const;
type ProBroKind = (typeof SUPPORTED_KINDS)[number];
type ModelTypeV2 = "chat" | "image" | "video" | "speech" | "transcription" | "embedding" | "decision";

const HEADER = [
  `# Source: ProBro public catalog ${CATALOG_ENDPOINT} and OpenCode provider config ${OPENCODE_ENDPOINT} (accessed ${ACCESSED}).`,
  "# ProBro's OpenCode capabilities and public catalog supply per-model modalities, limits and prices; chat output is capped at 8,192 tokens; reasoning controls follow the lab's first-party provider entry; costs are ProBro retail USD prices.",
].join("\n") + "\n";

const REASONING_CONTROLS: Record<string, ReasoningControls> = {
  "alibaba/qwen3.6-27b": { toggle: true, budget: {} },
  "alibaba/qwen3.6-35b-a3b": { toggle: true, budget: {} },
  "alibaba/qwen3.7-flash": { toggle: true, budget: { max: 262144 } },
  "alibaba/qwen3.7-max": { toggle: true, budget: {} },
  "alibaba/qwen3.7-plus": { toggle: true, budget: {} },
  "alibaba/qwen3.8-27b": { toggle: true, effort: ["low", "medium", "xhigh"], budget: { min: 0, max: 262144 } },
  "alibaba/qwen3.8-flash": { toggle: true, effort: ["low", "medium", "xhigh"], budget: { max: 262144 } },
  "alibaba/qwen3.8-max": { toggle: true, effort: ["low", "medium", "xhigh"], budget: { min: 0, max: 262144 } },
  "alibaba/qwen4-35b-a3b": { effort: ["none", "low", "high", "xhigh"], budget: { min: 1, max: 262144 } },
  "amazon/ergo-1.0": {},
  "anthropic/claude-fable-5": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-fable-5-1": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-fable-5-2": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-haiku-5-5": { toggle: true, effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-opus-4-7": { toggle: true, effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-opus-4-8": { toggle: true, effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-opus-5": { toggle: true, effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-opus-5-5": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-opus-5-6": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-sonnet-4-6": { toggle: true, effort: ["low", "medium", "high", "max"], budget: { min: 1024 } },
  "anthropic/claude-sonnet-5": { toggle: true, effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-sonnet-5-5": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "anthropic/claude-sonnet-5-6": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "bytedance-seed/seed-2.1-pro": { effort: ["none", "low", "medium", "high"] },
  "deepseek/deepseek-v4.1-flash": { effort: ["none", "low", "high", "max"] },
  "deepseek/deepseek-v4.1-flash-1017": { effort: ["none", "low", "high", "max"] },
  "deepseek/deepseek-v4.1-flash-1214": { toggle: true, effort: ["low", "high", "max"] },
  "google/gemini-3.1-flash-lite": { effort: ["minimal", "low", "medium", "high"] },
  "google/gemini-3.5-flash-lite": { effort: ["minimal", "low", "medium", "high"] },
  "google/gemini-3.6-flash": { effort: ["minimal", "low", "medium", "high"] },
  "google/gemini-3.7-flash": { effort: ["low", "medium", "high"] },
  "google/gemini-3.8-flash": { effort: ["low", "medium", "high"] },
  "google/gemini-4-argon": { effort: ["low", "medium", "high"] },
  "google/gemini-4-carbon": { effort: ["low", "medium", "high"] },
  "google/gemini-4-hydrogen": { effort: ["low", "medium", "high", "xhigh"] },
  "google/gemini-4-neon": { effort: ["low", "medium", "high", "xhigh"] },
  "google/gemini-helium": { effort: ["minimal", "low", "medium", "high", "xhigh"] },
  "google/gemma-4-26b-a4b-it": { effort: ["none", "high"] },
  "google/gemma-4-31b-it": { effort: ["none", "high"] },
  "inclusionai/ling-3.3-flash": { toggle: true },
  "meta/muse-glimmer-1.5": { effort: ["low", "medium", "high", "xhigh"] },
  "mindlab/macaron-v1.1-venti": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "minimax/MiniMax-M3": { toggle: true },
  "minimax/MiniMax-M3.1-Flash": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "minimax/MiniMax-M4": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "mistral/mistral-5-flash": { effort: ["low", "high", "max"] },
  "mistral/mistral-5-nano": { effort: ["low", "high", "max"] },
  "mistral/mistral-large-4": { effort: ["low", "medium", "high"] },
  "mistral/mistral-medium-3-5": { effort: ["none", "high"] },
  "moonshotai/kimi-k2.7-code": {},
  "moonshotai/kimi-k3": { effort: ["low", "high", "max"] },
  "moonshotai/kimi-k3.1-pro": { effort: ["low", "high", "max"] },
  "moonshotai/kimi-k3.2-flash": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "nvidia/nemotron-3.5-lightning": { toggle: true, budget: { min: -1, max: 32768 } },
  "openai/gpt-5.2-codex": { effort: ["low", "medium", "high", "xhigh"] },
  "openai/gpt-5.3-codex": { effort: ["none", "low", "medium", "high", "xhigh"] },
  "openai/gpt-5.4-mini": { effort: ["none", "low", "medium", "high", "xhigh"] },
  "openai/gpt-5.4-nano": { effort: ["none", "low", "medium", "high", "xhigh"] },
  "openai/gpt-5.6-luna": { effort: ["none", "low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-5.6-sol": { effort: ["none", "low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-5.6-terra": { effort: ["none", "low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-6-astra": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-6-luna": { effort: ["none", "low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-6.1-sol": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-6.1-terra": { effort: ["none", "low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-6.2-astra": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-6.2-sol": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "openai/gpt-6.3-astra": { effort: ["low", "medium", "high", "xhigh", "max"] },
  "tencent/hy4.1-flash": { effort: ["none", "high"] },
  "thinkingmachines/inkling-2-mini": { effort: ["none", "low", "medium", "high", "xhigh", "max"] },
  "thinkingmachines/inkling-2-small": { effort: ["none", "low", "medium", "high", "xhigh", "max"] },
  "zhipuai/glm-5.2": { toggle: true, effort: ["high", "max"] },
  "zhipuai/glm-5.3": { effort: ["low", "high", "max"] },
  "zhipuai/glm-5.3-flash": { effort: ["low", "high", "max"] },
  "zhipuai/glm-5.3-flashx-legal": { effort: ["low", "high", "max"] },
  "zhipuai/glm-5.4": { effort: ["low", "high", "max"] },
};

// Exact wire paths from the first-party provider headers for every toggle control.
const REASONING_HEADERS: Record<string, string> = {
  "alibaba/qwen3.6-27b": "# Toggle: enable_thinking true|false\n# Budget: thinking_budget (integer reasoning tokens)",
  "alibaba/qwen3.6-35b-a3b": "# Toggle: enable_thinking true|false\n# Budget: thinking_budget (integer reasoning tokens)",
  "alibaba/qwen3.7-flash": "# Toggle: enable_thinking true|false\n# Budget: thinking_budget (maximum 262144 tokens)",
  "alibaba/qwen3.7-max": "# Toggle: enable_thinking true|false\n# Budget: thinking_budget (integer reasoning tokens)",
  "alibaba/qwen3.7-plus": "# Toggle: enable_thinking true|false\n# Budget: thinking_budget (integer reasoning tokens)",
  "alibaba/qwen3.8-27b": "# Toggle: enable_thinking true|false\n# Effort: reasoning_effort = low|medium|xhigh\n# Budget: thinking_budget 0..262144 (not combinable with reasoning_effort)",
  "alibaba/qwen3.8-flash": "# Toggle: enable_thinking true|false\n# Effort: reasoning_effort = low|medium|xhigh\n# Budget: thinking_budget (maximum 262144 tokens)",
  "alibaba/qwen3.8-max": "# Toggle: enable_thinking true|false\n# Effort: reasoning_effort = low|medium|xhigh\n# Budget: thinking_budget 0..262144 (not combinable with reasoning_effort)",
  "alibaba/qwen4-35b-a3b": "# Budget: thinking_budget 1..262144 tokens",
  "anthropic/claude-haiku-5-5": "# Toggle: thinking.type = adaptive|disabled\n# Effort: reasoning_effort = low|medium|high|xhigh|max",
  "anthropic/claude-opus-4-7": "# Toggle: thinking.type = adaptive|disabled\n# Effort: reasoning_effort = low|medium|high|xhigh|max",
  "anthropic/claude-opus-4-8": "# Toggle: thinking.type = adaptive|disabled\n# Effort: reasoning_effort = low|medium|high|xhigh|max",
  "anthropic/claude-opus-5": "# Toggle: thinking.type = adaptive|disabled\n# Effort: reasoning_effort = low|medium|high|xhigh|max",
  "anthropic/claude-sonnet-4-6": "# Toggle: thinking.type = adaptive|enabled|disabled\n# Effort: reasoning_effort = low|medium|high|max\n# Budget: thinking.budget_tokens (minimum 1024 tokens)",
  "anthropic/claude-sonnet-5": "# Toggle: thinking.type = adaptive|disabled\n# Effort: reasoning_effort = low|medium|high|xhigh|max",
  "deepseek/deepseek-v4.1-flash": "# Toggle: thinking.type = enabled|disabled\n# Effort: reasoning_effort = low|high|max",
  "deepseek/deepseek-v4.1-flash-1017": "# Toggle: thinking.type = enabled|disabled\n# Effort: reasoning_effort = low|high|max",
  "deepseek/deepseek-v4.1-flash-1214": "# Toggle: thinking.type = enabled|disabled\n# Effort: reasoning_effort = low|high|max",
  "inclusionai/ling-3.3-flash": "# Toggle: reasoning.enabled = true|false",
  "minimax/MiniMax-M3": "# Toggle: thinking.type = adaptive|disabled",
  "nvidia/nemotron-3.5-bolt-e4b": "# Toggle: chat_template_kwargs.enable_thinking = true|false",
  "nvidia/nemotron-3.5-lightning": "# Toggle: chat_template_kwargs.enable_thinking = true|false\n# Budget: reasoning_budget -1..32768 tokens",
  "zhipuai/glm-5.2": "# Toggle: thinking.type = enabled|disabled\n# Effort: reasoning_effort = high|max",
};

type ReasoningControls = {
  toggle?: true;
  effort?: Array<"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "default">;
  budget?: { min?: number; max?: number };
};

type BaseResolution = { baseModel: string; nameSuffix?: string };

const BASE_MODEL_ALIASES: Record<string, string> = {
  // Chat aliases and ProBro display IDs.
  "gpt-6-2-astra-pro": "openai/gpt-6.2-astra",
  "gpt-6-2-sol-pro": "openai/gpt-6.2-sol",
  "gpt-6-1-terra-pro": "openai/gpt-6.1-terra",
  "gpt-6-astra-pro": "openai/gpt-6-astra",
  "gpt-6-1-sol-pro": "openai/gpt-6.1-sol",
  "gpt-6-luna-pro": "openai/gpt-6-luna",
  "gpt-5-6-terra-pro": "openai/gpt-5.6-terra",
  "gpt-5-6-sol-pro": "openai/gpt-5.6-sol",
  "gpt-5-6-luna-pro": "openai/gpt-5.6-luna",
  "devstral-2-123b-instruct-2512": "mistral/devstral-2512",
  "nemotron-3-5-bolt-free": "nvidia/nemotron-3.5-bolt-e4b",
  "minimax-m3-1-flash-free": "minimax/MiniMax-M3.1-Flash",
  "gemini-4-helium": "google/gemini-helium",
  "gemma-4-31b-gembrain-uncensored": "google/gemma-4-31b-it",
  "abliterated-model-large-flash": "deepseek/deepseek-v4.1-flash-1017",
  "hy4-1-flash": "tencent/hy4.1-flash",
  "muse-glimmer-1-5": "meta/muse-glimmer-1.5",
  "muse-glimmer-1-5-30b-uncensored": "meta/muse-glimmer-1.5",
  "muse-glimmer-1-5-abliterated": "meta/muse-glimmer-1.5",
  "nemotron-3-5-lightning": "nvidia/nemotron-3.5-lightning",
  "ling-3-3-flash": "inclusionai/ling-3.3-flash",
  "doubao-seed-2-1-pro": "bytedance-seed/seed-2.1-pro",
  "macaron-v1-1-venti-max": "mindlab/macaron-v1.1-venti",
  "macaron-v1-1-venti-ultra": "mindlab/macaron-v1.1-venti",
  "gemma4-31b": "google/gemma-4-31b-it",
  "gemma-4-26b-a4b": "google/gemma-4-26b-a4b-it",
  "llama3-3-70b": "meta/llama-3.3-70b-instruct",
  "ergo-1-0": "amazon/ergo-1.0",
  "qwen3-6-27b": "alibaba/qwen3.6-27b",
  "qwen3-6-35b-a3b": "alibaba/qwen3.6-35b-a3b",
  "qwen3-8-27b": "alibaba/qwen3.8-27b",
  "glm-5-3": "zhipuai/glm-5.3",
  "glm-5-4": "zhipuai/glm-5.4",
  "deepseek-v4-1-flash-1214": "deepseek/deepseek-v4.1-flash-1214",
  "kimi-k3-1-pro": "moonshotai/kimi-k3.1-pro",
  "gpt-oss-120b": "openai/gpt-oss-120b",
  "inkling-2-small": "thinkingmachines/inkling-2-small",
  "qwen3-coder-next": "alibaba/qwen3-coder-next",
  "arlen-1": "moonshotai/kimi-k3.1-pro",
  "mistral-nemo-instruct-2407": "mistral/mistral-nemo",
  "minimax-m4": "minimax/MiniMax-M4",
  "minimax-m3": "minimax/MiniMax-M3",
  "minimax-m3-1-flash": "minimax/MiniMax-M3.1-Flash",
  "orcacyber-glm-5-4": "zhipuai/glm-5.4",
  "cyberseek-1214": "deepseek/deepseek-v4.1-flash-1214",
  "deepseek-rsi": "deepseek/deepseek-v4.1-flash-1214",
  "deepseek-rsi-thinking": "deepseek/deepseek-v4.1-flash-1214",
  "nemochonk-nano-95b-a7b-uncensored": "mistral/mistral-5-nano",
  // Media, embedding and decision aliases.
  "sov-omni-1-mini": "salesforce/sov-omni-1-mini",
  "gemma-4-31b-it": "google/gemma-4-31b-it",
  "bge-base-en-v1-5": "baai/bge-base-en-v1.5",
  "bge-large-en-v1-5": "baai/bge-large-en-v1.5",
  "bge-m3": "baai/bge-m3",
  "bge-small-en-v1-5": "baai/bge-small-en-v1.5",
  "embeddinggemma-2": "google/embeddinggemma-2",
  "text-embedding-3-large": "openai/text-embedding-3-large",
  "text-embedding-3-small": "openai/text-embedding-3-small",
  "text-embedding-ada-002": "openai/text-embedding-ada-002",
  "bison-1": "baseten/bison-1",
  "clef": "cloudflare/clef",
  "clef-2": "cloudflare/clef-2",
  "clef-flash": "cloudflare/clef-flash",
  "decision-model": "alibaba/decision-model",
  "groundhog-1": "baseten/groundhog-1",
  "jev-latest": "typesafe/jev-latest",
  "kev-4b": "jaredpalmer/kev-4b",
  "muse-image-2": "meta/muse-image-2.0",
  "qwen-image-3-5": "alibaba/qwen-image-3.5",
  "qwen-image-3-uncensored": "alibaba/qwen-image-3.0",
  "qwen-edit-uncensored": "alibaba/qwen-image-3.5",
  "seedream-5-0-pro-edit": "bytedance-seed/seedream-5.0-pro",
  "bytedance-seedance-2-6": "bytedance-seed/seedance-2.6",
  "bytedance-seedance-2-6-flash": "bytedance-seed/seedance-2.6-flash",
  "ltx-2-3-spicy-i2v": "lightricks/ltx-2.3-pro",
  "minimax-h3-spicy-i2v": "minimax/MiniMax-H3",
  "seedance-2-0-fast-spicy-i2v": "bytedance-seed/seedance-2.0-fast",
  "seedance-2-5-spicy-i2v": "bytedance-seed/seedance-2.5",
  "wan-2-7-spicy-i2v": "alibaba/wan2.7",
  "wan-3-0-spicy-i2v": "alibaba/wan3.0-video",
  "eleven-v4": "elevenlabs/eleven_v4",
  "eleven-v4-turbo": "elevenlabs/eleven_v4_turbo",
  "elevenlabs-turbo-v2-5": "elevenlabs/eleven_turbo_v2_5",
  "elevenlabs-v3": "elevenlabs/eleven_v3",
  "flash-v2-5": "elevenlabs/eleven_flash_v2_5",
  "multilingual-v2": "elevenlabs/eleven_multilingual_v2",
  "asr": "nvidia/nemotron-3.5-asr-streaming-multilingual-0.6b",
  "cohere-transcribe-2-0": "cohere/cohere-transcribe-2.0",
  "gemini-transcribe-1": "google/gemini-transcribe-1",
  "parakeet-tdt-0-6b-v3": "nvidia/parakeet-tdt-0.6b-v3",
  "scribe-v3": "elevenlabs/scribe_v3",
  "whisper-large-v3": "openai/whisper-large-v3",
  "embed-5-fast": "cohere/embed-v5.0-fast",
  "embed-5-pro": "cohere/embed-v5.0-pro",
  "gemini-embedding": "google/gemini-embedding-001",
  "gemini-embedding-001": "google/gemini-embedding-001",
  "nemotron-3-5-embed-1b-bf16": "nvidia/nemotron-3.5-embed-1b",
  "nemotron-3-5-embed-8b-bf16": "nvidia/nemotron-3.5-embed-8b",
  "qwen3-embedding-0-6b": "alibaba/qwen3-embedding-0.6b",
  "decision-large": "vllm-sr/d3",
  "decision-medium": "vllm-sr/d3-flash",
  "decision-small": "vllm-sr/d3-mini",
  "drex": "nace-ai/drex-max-v2.5",
  "drex-max-finance": "nace-ai/drex-max-finance",
  "gpt-6-luna-decisions": "openai/gpt-6-luna",
  "jev-1-13": "typesafe/jev-1.13.0",
  "jev-1-14": "typesafe/jev-1.14.0",
  "jev-1-16": "typesafe/jev-1.16.0",
  "liquid-d1": "liquid/d1",
  "nemotron-3-5-decision-8b": "nvidia/nemotron-3.5-decision-8b",
  "pplx-decider-v1-2": "perplexity/pplx-decider-v1.2",
  "pplx-decider-v1-3": "perplexity/pplx-decider-v1.3",
  "rune-26b-a4b": "surogate/rune-26b-a4b",
};

const BASE_MODEL_PREFIXES: Array<[string, string[]]> = [
  ["claude-", ["anthropic"]],
  ["gpt-", ["openai"]],
  ["gemini-", ["google"]],
  ["grok-", ["xai"]],
  ["kimi-", ["moonshotai"]],
  ["glm-", ["zhipuai"]],
  ["qwen", ["alibaba"]],
  ["minimax-", ["minimax"]],
  ["deepseek-", ["deepseek"]],
  ["mimo-", ["xiaomi"]],
  ["mistral-", ["mistral"]],
  ["codestral-", ["mistral"]],
  ["devstral-", ["mistral"]],
  ["magistral-", ["mistral"]],
  ["ministral-", ["mistral"]],
  ["pixtral-", ["mistral"]],
  ["voxtral-", ["mistral"]],
  ["ling-", ["inclusionai"]],
  ["nemotron-", ["nvidia"]],
  ["macaron-", ["mindlab"]],
  ["inkling-", ["thinkingmachines"]],
];

const VARIANT_LABELS: Record<string, string> = {
  uncensored: "Uncensored",
  abliterated: "Abliterated",
  obliterated: "Obliterated",
  thinking: "Thinking",
  tee: "TEE",
  fp8: "FP8",
  fast: "Fast",
  "hauhaucs-aggressive": "Aggressive",
};

function applyVersionDots(id: string) {
  return id
    .replace(/([a-z])(\d+)-(\d+)/g, "$1$2.$3")
    .replace(/-(\d+)-(\d+)(?=-|$)/g, "-$1.$2");
}

function idVariants(id: string) {
  const variants = [id];
  const add = (value: string) => {
    if (value !== "" && !variants.includes(value)) variants.push(value);
  };
  add(applyVersionDots(id));
  for (const suffix of ["-free", "-pro"]) {
    if (!id.endsWith(suffix)) continue;
    const stripped = id.slice(0, -suffix.length);
    add(stripped);
    add(applyVersionDots(stripped));
  }
  return variants;
}

function prefixesFor(id: string) {
  return BASE_MODEL_PREFIXES.find(([prefix]) => id.startsWith(prefix))?.[1] ?? [];
}

function resolveDirectBaseModel(id: string) {
  for (const variant of idVariants(id)) {
    for (const prefix of prefixesFor(variant)) {
      const candidate = `${prefix}/${variant}`;
      if (rawLabModel(candidate) !== undefined) return candidate;
    }
    for (const prefix of prefixesFor(id)) {
      const candidate = `${prefix}/${variant}`;
      if (rawLabModel(candidate) !== undefined) return candidate;
    }
    const unique = resolveModelMetadataBaseModel(variant);
    if (unique !== undefined && rawLabModel(unique) !== undefined) return unique;
  }
  return undefined;
}

function slugifyDisplayName(name: string) {
  return name
    .normalize("NFKD")
    .replace(/\([^)]*\)/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function stripVariantSuffixes(id: string): { core: string; labels: string[] } {
  const labels: string[] = [];
  let core = id;
  for (;;) {
    if (core in BASE_MODEL_ALIASES) break;
    const prefix = /^tee-(.+)$/i.exec(core);
    if (prefix !== null) {
      labels.unshift(VARIANT_LABELS.tee!);
      core = prefix[1]!;
      continue;
    }
    const suffix = /^(.*)-(uncensored|abliterated|obliterated|thinking|tee|fp8|fast|hauhaucs-aggressive)$/i.exec(core);
    if (suffix === null) break;
    labels.unshift(VARIANT_LABELS[suffix[2]!.toLowerCase()]!);
    core = suffix[1]!;
  }
  return { core, labels };
}

export function resolveProBroBaseModelInfo(id: string, displayName?: string): BaseResolution | undefined {
  const explicit = BASE_MODEL_ALIASES[id];
  if (explicit !== undefined && rawLabModel(explicit) !== undefined) return { baseModel: explicit };
  const direct = resolveDirectBaseModel(id);
  if (direct !== undefined) return { baseModel: direct };
  const stripped = stripVariantSuffixes(id);
  if (stripped.core !== id) {
    const alias = BASE_MODEL_ALIASES[stripped.core];
    if (alias !== undefined && rawLabModel(alias) !== undefined) {
      return { baseModel: alias, nameSuffix: stripped.labels.join(" ") };
    }
    const base = resolveDirectBaseModel(stripped.core);
    if (base !== undefined) return { baseModel: base, nameSuffix: stripped.labels.join(" ") };
  }
  if (displayName !== undefined) {
    const slug = slugifyDisplayName(displayName);
    if (slug !== "") {
      const base = resolveDirectBaseModel(slug);
      if (base !== undefined) return { baseModel: base };
    }
  }
  return undefined;
}

export function resolveProBroBaseModel(id: string, displayName?: string) {
  return resolveProBroBaseModelInfo(id, displayName)?.baseModel;
}

const FULL_MODEL_SPECS: Record<string, FullModelSpec> = {
  "alia-40b-instruct": {
    open_weights: true,
    release_date: "2026-12-29",
    capabilities: { tools: { supported: true }, reasoning: { supported: false }, structured_output: true },
  },
  "blitz-1": {
    open_weights: false,
    release_date: "2026-12-30",
    capabilities: {
      tools: { supported: true },
      reasoning: { supported: true, effort: ["none", "low", "high", "xhigh"] },
      structured_output: true,
    },
  },
  "hydra-1-flash": {
    open_weights: true,
    release_date: "2026-12-17",
    capabilities: {
      tools: { supported: true },
      reasoning: { supported: true, effort: ["low", "high", "max"] },
      structured_output: false,
    },
  },
  "probro/code-smart": {
    open_weights: false,
    release_date: "2026-12-20",
    capabilities: {
      tools: { supported: true },
      reasoning: { supported: true },
      structured_output: false,
    },
    modalities: { input: ["text", "image", "application/pdf", "audio", "video"], output: ["text"] },
    limit: { context: 1_000_000, output: HOST_OUTPUT_CAP },
    noCost: true,
    header: "# Virtual router: ProBro Code Smart routes simple steps and file reads to a fast economical model, escalating complex or failing work to a stronger model. Reasoning effort depends on the selected route.\n",
  },
  "probro/budget-guard": {
    open_weights: false,
    release_date: "2026-12-20",
    capabilities: {
      tools: { supported: true },
      reasoning: { supported: true },
      structured_output: false,
    },
    modalities: { input: ["text", "image", "application/pdf", "audio", "video"], output: ["text"] },
    limit: { context: 1_000_000, output: HOST_OUTPUT_CAP },
    noCost: true,
    header: "# Virtual router: ProBro Budget Guard steps requests down to more affordable models as an API key's spending limit is consumed and stops at 100%. Reasoning effort depends on the selected route.\n",
  },
  "gemini-nano-banana-3": {
    open_weights: false,
    release_date: "2026-12-08",
    modalities: {
      input: ["text", "image/png", "image/jpeg", "image/webp", "image/heic", "image/heif", "audio"],
      output: ["text"],
    },
    capabilities: { tools: { supported: false }, reasoning: { supported: false }, structured_output: false },
  },
  "chroma": { type: "image", open_weights: false, release_date: "2026-12-16" },
  "hidream-o1-image": { type: "image", open_weights: false, release_date: "2026-12-16" },
  "hidream-o1-image-dev": { type: "image", open_weights: false, release_date: "2026-12-16" },
  "sand-ai-magi-2-5": { type: "video", open_weights: false, release_date: "2026-12-30" },
  "pplx-embed-v2-context-0-6b": {
    type: "embedding",
    open_weights: true,
    release_date: "2026-11-20",
    modalities: { input: ["text"], output: ["embedding"] },
    limit: { context: 32_000, output: 0 },
  },
  "pplx-embed-v2-context-9b": {
    type: "embedding",
    open_weights: true,
    release_date: "2026-11-20",
    modalities: { input: ["text"], output: ["embedding"] },
    limit: { context: 32_000, output: 0 },
  },
  "clef-omni": { type: "decision", open_weights: true, release_date: "2026-10-09", limit: { output: 0 } },
  "eu-jeff-1-0-0": { type: "decision", open_weights: false, release_date: "2026-10-16", limit: { output: 0 } },
  "eu-jeff-latest": { type: "decision", open_weights: false, release_date: "2026-10-16", limit: { output: 0 } },
  "kev-9b": { type: "decision", open_weights: false, release_date: "2026-10-31", limit: { output: 0 } },
};

type FullModelSpec = {
  type?: ModelTypeV2;
  open_weights: boolean;
  release_date: string;
  capabilities?: Record<string, unknown>;
  modalities?: { input?: string[]; output?: string[] };
  limit?: { context?: number; output?: number };
  noCost?: boolean;
  header?: string;
};

export const ProBroRow = z
  .object({
    id: z.string().min(1),
    kind: z.string().min(1),
    price: z.string().optional(),
    unit: z.string().optional(),
    modalities: z.array(z.string()).optional(),
    context_length: z.number().int().positive().optional(),
    card: z.array(z.unknown()).optional(),
    tiers: z.array(z.string()).optional(),
    image_input: z.boolean().optional(),
    virtual: z.boolean().optional(),
    capabilities: z
      .object({
        reasoning: z.boolean().optional(),
        tools: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
    reasoning: z.boolean().optional(),
    tool_call: z.boolean().optional(),
  })
  .passthrough();

function mergeProBroRows(rows: ProBroRow[]) {
  const byID = new Map<string, ProBroRow>();
  for (const row of rows) {
    const previous = byID.get(row.id);
    if (previous === undefined) {
      byID.set(row.id, row);
      continue;
    }
    const merged: ProBroRow = { ...previous, ...row };
    if (previous.modalities !== undefined || row.modalities !== undefined) {
      merged.modalities = [...new Set([...(previous.modalities ?? []), ...(row.modalities ?? [])])];
    } else {
      delete merged.modalities;
    }
    if (row.card === undefined && previous.card !== undefined) merged.card = previous.card;
    if (row.context_length === undefined && previous.context_length !== undefined) merged.context_length = previous.context_length;
    if (row.tiers === undefined && previous.tiers !== undefined) merged.tiers = previous.tiers;
    if (row.image_input === undefined && previous.image_input !== undefined) merged.image_input = previous.image_input;
    byID.set(row.id, merged);
  }
  return byID;
}

export function parseProBroRate(rate: string | undefined, price: string | undefined) {
  const text = RATE_PATTERN.test(rate ?? "") ? rate : price;
  if (text === undefined) return undefined;
  const parts = text.split("/");
  if (parts.length !== 2) return undefined;
  const input = Number(parts[0]?.trim());
  const output = Number(parts[1]?.trim());
  if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) return undefined;
  return { input: roundPrice(input), output: roundPrice(output) };
}

const RATE_PATTERN = TOKEN_RATE;

function roundPrice(value: number) {
  return Math.round(value * 1e8) / 1e8;
}

export function parseProBroMediaPrice(price: string | undefined, unit: string | undefined, kind: ProBroKind, tiers: string[] | undefined) {
  if (price === undefined || unit === undefined) return undefined;
  if (kind === "image" && unit !== "image") return undefined;
  if (kind === "video" && unit !== "video") return undefined;
  if (kind === "tts" && unit !== "тыс. символов") return undefined;
  if (kind === "asr" && unit !== "мин без keyterm") return undefined;
  const values = price.split("/").map((part) => part.trim());
  if (values.length === 0 || values.some((value) => !NUMBER.test(value))) return undefined;
  const numbers = values.map((value) => roundPrice(Number(value)));
  if (numbers.length > 1 && (tiers === undefined || tiers.length !== numbers.length)) return undefined;
  return { values: numbers, unit, tiers: tiers ?? [] };
}

export const ProBroCatalog = z
  .object({
    active: z.array(z.string().min(1)).min(1, "ProBro returned no active models"),
    activeUncensored: z.array(z.string().min(1)).optional(),
    data: z.array(ProBroRow).min(1, "ProBro returned no catalog rows"),
    rates: z.record(z.string()).optional(),
  })
  .passthrough()
  .superRefine((catalog, context) => {
    if (new Set(catalog.active).size !== catalog.active.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "ProBro returned duplicate active model IDs" });
    }
    const uncensored = catalog.activeUncensored ?? [];
    if (new Set(uncensored).size !== uncensored.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "ProBro returned duplicate active uncensored model IDs" });
    }
    const kinds = new Map<string, string>();
    for (const row of catalog.data) {
      const kind = kinds.get(row.id);
      if (kind !== undefined && kind !== row.kind) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["data", row.id],
          message: "ProBro returned conflicting kinds for a duplicate catalog model",
        });
      }
      kinds.set(row.id, row.kind);
    }
    const rows = mergeProBroRows(catalog.data);
    for (const id of new Set([...catalog.active, ...uncensored])) {
      const row = rows.get(id);
      if (row === undefined) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["active", id], message: "Active ProBro model has no catalog row" });
        continue;
      }
      if (!SUPPORTED_KINDS.includes(row.kind as ProBroKind)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["data", id, "kind"], message: "Unsupported ProBro model kind" });
        continue;
      }
      if (row.virtual === true) continue;
      const kind = row.kind as ProBroKind;
      if (kind === "chat" || kind === "decision" || kind === "embedding") {
        const rate = catalog.rates?.[id];
        if (rate !== undefined && !TOKEN_RATE.test(rate)) {
          context.addIssue({ code: z.ZodIssueCode.custom, path: ["rates", id], message: "Invalid ProBro token price" });
        } else if (parseProBroRate(rate, row.price) === undefined) {
          context.addIssue({ code: z.ZodIssueCode.custom, path: ["data", id, "price"], message: "Invalid or missing ProBro token price" });
        }
      } else if (parseProBroMediaPrice(row.price, row.unit, kind, row.tiers) === undefined) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["data", id, "price"], message: "Invalid or missing ProBro media price" });
      }
    }
  });

export type ProBroRow = z.infer<typeof ProBroRow>;

const OpenCodeModel = z
  .object({
    capabilities: z
      .object({
        input: z.array(z.string()).optional(),
        output: z.array(z.string()).optional(),
        reasoning: z.object({ supported: z.boolean() }).passthrough().optional(),
        tools: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
    limit: z
      .object({
        context: z.number().int().positive().optional(),
        output: z.number().int().positive().optional(),
      })
      .passthrough()
      .optional(),
    description: z.string().optional(),
  })
  .passthrough();

const OpenCodeConfig = z
  .object({
    providers: z.record(
      z
        .object({
          models: z.record(OpenCodeModel),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export type ProBroSourceModel = {
  id: string;
  kind: ProBroKind;
  name?: string;
  description?: string;
  inputModalities?: string[];
  outputModalities?: string[];
  contextLength?: number;
  outputLimit?: number;
  reasoning?: boolean;
  tools?: boolean;
  input?: number;
  output?: number;
  mediaPrice?: { values: number[]; unit: string; tiers: string[] };
  virtual?: boolean;
  uncensored?: boolean;
};

const KIND_MODALITY_ORDER = ["text", "image", "pdf", "audio", "video"] as const;
type Category = (typeof KIND_MODALITY_ORDER)[number];

function normalizeCategories(input: string[] | undefined) {
  if (input === undefined) return undefined;
  const seen = new Set<Category>();
  for (const item of input) {
    const normalized = item === "file" ? "pdf" : item;
    if ((KIND_MODALITY_ORDER as readonly string[]).includes(normalized)) seen.add(normalized as Category);
  }
  if (seen.size === 0) return undefined;
  return KIND_MODALITY_ORDER.filter((category) => seen.has(category));
}

function categoryTypes(categories: string[] | undefined) {
  return normalizeCategories(categories)?.map((category) => category === "pdf" ? "application/pdf" : category);
}

function cleanTitle(title: string | undefined) {
  if (title === undefined) return undefined;
  const trimmed = title.replace(/\s+/g, " ").trim();
  if (trimmed === "") return undefined;
  return trimmed.replace(/\(([^()]*)$/, "($1)");
}

function cardTitle(row: ProBroRow) {
  const title = row.card?.[2];
  return typeof title === "string" ? cleanTitle(title) : undefined;
}

function cardDescription(row: ProBroRow) {
  for (const index of [4, 3]) {
    const text = row.card?.[index];
    if (typeof text === "string" && text.trim() !== "") return text.trim();
  }
  return undefined;
}

function rowReasoning(row: ProBroRow) {
  return row.capabilities?.reasoning ?? row.reasoning;
}

function rowTools(row: ProBroRow) {
  return row.capabilities?.tools ?? row.tool_call;
}

function extractOpenCodeModels(raw: unknown) {
  const parsed = OpenCodeConfig.safeParse(raw);
  if (!parsed.success) return {};
  return parsed.data.providers.probro?.models ?? {};
}

export function parseModels(raw: unknown, fetchedOpenCode: unknown = undefined): ProBroSourceModel[] {
  const wrapped = raw !== null && typeof raw === "object" && "catalog" in raw
    ? raw as { catalog: unknown; opencode?: unknown }
    : { catalog: raw, opencode: fetchedOpenCode };
  const catalog = ProBroCatalog.parse(wrapped.catalog);
  const rows = mergeProBroRows(catalog.data);
  const opencode = extractOpenCodeModels(wrapped.opencode);
  const uncensored = new Set(catalog.activeUncensored ?? []);
  const models: ProBroSourceModel[] = [];
  for (const id of new Set([...catalog.active, ...uncensored])) {
    const row = rows.get(id);
    if (row === undefined || !SUPPORTED_KINDS.includes(row.kind as ProBroKind)) continue;
    const kind = row.kind as ProBroKind;
    const oc = opencode[id];
    const ocCapabilities = oc?.capabilities;
    const inputModalities = normalizeCategories(ocCapabilities?.input);
    const catalogInput = normalizeCategories(row.modalities);
    const decisionInput = kind === "decision" && row.image_input === true
      ? normalizeCategories([...(catalogInput ?? ["text"]), "image"])
      : catalogInput;
    const input = inputModalities ?? decisionInput ?? (kind === "embedding" || kind === "decision" ? ["text"] : kind === "asr" ? ["audio"] : ["text"]);
    const output = kind === "decision"
      ? ["decision"]
      : kind === "embedding"
        ? ["embedding"]
        : normalizeCategories(ocCapabilities?.output) ?? (kind === "chat" ? ["text"] : undefined);
    const tokenRate = row.virtual === true ? undefined : parseProBroRate(catalog.rates?.[id], row.price);
    const mediaPrice = kind === "image" || kind === "video" || kind === "tts" || kind === "asr"
      ? parseProBroMediaPrice(row.price, row.unit, kind, row.tiers)
      : undefined;
    const model: ProBroSourceModel = {
      id,
      kind,
      ...(cardTitle(row) !== undefined ? { name: cardTitle(row) } : {}),
      ...(cardDescription(row) !== undefined ? { description: cardDescription(row) } : {}),
      inputModalities: input,
      ...(output !== undefined ? { outputModalities: output } : {}),
      ...(oc?.limit?.context !== undefined ? { contextLength: oc.limit.context } : row.context_length !== undefined ? { contextLength: row.context_length } : {}),
      ...(oc?.limit?.output !== undefined ? { outputLimit: oc.limit.output } : {}),
      ...(ocCapabilities?.reasoning?.supported !== undefined ? { reasoning: ocCapabilities.reasoning.supported } : rowReasoning(row) !== undefined ? { reasoning: rowReasoning(row) } : {}),
      ...(ocCapabilities?.tools !== undefined ? { tools: ocCapabilities.tools } : rowTools(row) !== undefined ? { tools: rowTools(row) } : {}),
      ...(tokenRate !== undefined ? { input: tokenRate.input, output: tokenRate.output } : {}),
      ...(mediaPrice !== undefined ? { mediaPrice } : {}),
      ...(row.virtual === true ? { virtual: true } : {}),
      ...(uncensored.has(id) ? { uncensored: true } : {}),
    };
    models.push(model);
  }
  if (models.length === 0) throw new Error("ProBro returned no supported active models");
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

async function fetchJson(fetcher: typeof fetch, url: string) {
  const response = await fetcher(url, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`ProBro request failed: ${response.status} ${response.statusText} (${url})`);
  return response.json();
}

export async function fetchProBroSources(fetcher: typeof fetch = fetch) {
  const catalog = await fetchJson(fetcher, CATALOG_ENDPOINT);
  let opencode: unknown;
  try {
    opencode = await fetchJson(fetcher, OPENCODE_ENDPOINT);
  } catch {
    opencode = undefined;
  }
  return { catalog, opencode };
}

function normalizeNameKey(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function baseLabName(baseModel: string) {
  const raw = rawLabModel(baseModel) as { name?: unknown } | undefined;
  return typeof raw?.name === "string" ? raw.name : undefined;
}

function isDirectBaseID(id: string, baseModel: string) {
  const baseSlug = baseModel.split("/").at(-1) ?? baseModel;
  return [id, applyVersionDots(id)].some((variant) => normalizeNameKey(variant) === normalizeNameKey(baseSlug));
}

function modelDisplayName(model: ProBroSourceModel, baseModel: string | undefined, suffix: string | undefined) {
  const baseName = baseModel === undefined ? undefined : baseLabName(baseModel);
  const candidate = model.name ?? (suffix !== undefined && suffix !== "" && baseName !== undefined ? `${baseName} ${suffix}` : undefined);
  if (candidate === undefined) return undefined;
  if (baseName !== undefined && normalizeNameKey(candidate) === normalizeNameKey(baseName)) return undefined;
  if (baseModel !== undefined && isDirectBaseID(model.id, baseModel) && model.name !== undefined) return undefined;
  return candidate;
}


function reasoningCapability(baseModel: string) {
  const controls = REASONING_CONTROLS[baseModel];
  if (controls === undefined) return { supported: true };
  return { supported: true, ...controls };
}

type LabInfo = {
  type?: string;
  name?: string;
  modalities?: { input?: string[]; output?: string[] };
  capabilities?: {
    tools?: { supported?: boolean };
    reasoning?: { supported?: boolean };
    top_k?: boolean;
  };
  limit?: { context?: number; input?: number; output?: number };
};

function labBaseCategories(base: string) {
  const raw = rawLabModel(base) as LabInfo | undefined;
  const input = raw?.modalities?.input;
  if (!Array.isArray(input)) return undefined;
  return normalizeCategories(input.map((item) => mimeKind(item)));
}

function exactModalities(base: string, categories: string[] | undefined) {
  if (categories === undefined) return undefined;
  const normalized = normalizeCategories(categories);
  if (normalized === undefined) return undefined;
  const expand = exactInputTypes(base);
  return expand(normalized.map((category) => category === "pdf" ? "application/pdf" : category))
    .map((value) => value === "pdf" ? "application/pdf" : value);
}

function sameCategories(a: string[] | undefined, b: string[] | undefined) {
  const left = (a ?? []).slice().sort().join("|");
  const right = (b ?? []).slice().sort().join("|");
  return left === right;
}

function setModalities(
  doc: Record<string, unknown>,
  base: string,
  model: ProBroSourceModel,
  outputOverride?: string[],
) {
  const raw = rawLabModel(base) as LabInfo | undefined;
  const baseInput = labBaseCategories(base);
  const hostInput = normalizeCategories(model.inputModalities);
  const baseOutput = raw?.modalities?.output;
  const modalityChanged = hostInput !== undefined && !sameCategories(hostInput, baseInput)
    || (outputOverride !== undefined && !sameCategories(outputOverride, baseOutput));
  if (!modalityChanged) return;
  const input = exactModalities(base, hostInput ?? baseInput) ?? baseInput?.map((category) => category === "pdf" ? "application/pdf" : category) ?? ["text"];
  const output = outputOverride ?? baseOutput ?? categoryTypes(model.outputModalities) ?? ["text"];
  doc.modalities = { input, output };
}

function mediaCost(model: ProBroSourceModel) {
  const price = model.mediaPrice;
  if (price === undefined) return undefined;
  if (model.kind === "image") {
    return { image: { output: { unit: "image", price: price.values[0] } } };
  }
  if (model.kind === "video") {
    const output: Record<string, unknown> = { unit: "second", price: price.values[0] };
    if (price.values.length > 1) {
      output.overrides = price.values.slice(1).map((value, index) => ({
        when: { resolution: { equals: price.tiers[index + 1] } },
        price: value,
      }));
    }
    return { video: { output } };
  }
  if (model.kind === "tts") {
    return { text: { input: { unit: "character", price: Math.round(price.values[0]! * 1000 * 1e6) / 1e6 } } };
  }
  if (model.kind === "asr") {
    return { audio: { input: { unit: "minute", price: price.values[0] } } };
  }
  return undefined;
}

function tokenCost(model: ProBroSourceModel, options: { output?: boolean } = {}) {
  if (model.input === undefined || model.output === undefined) return undefined;
  if (options.output === false) return { text: { input: { price: model.input } } };
  return { text: { input: { price: model.input }, output: { price: model.output } } };
}

function apiFor(kind: ProBroKind) {
  switch (kind) {
    case "image":
      return { images: { sdk: { opencodeai: "@opencode/ai/providers/openai-compatible/images" } } };
    case "video":
      return { videos: { sdk: { aisdk: "none", opencodeai: "none" } } };
    case "tts":
      return { speech: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/speech" } } };
    case "asr":
      return { transcriptions: { sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/transcriptions" } } };
    case "embedding":
      return { embeddings: { sdk: { aisdk: "@ai-sdk/openai-compatible", opencodeai: "@opencode/ai/providers/openai-compatible/embeddings" } } };
    case "decision":
      return {
        systemone: {
          path: "/decisions",
          compatibility: { media_input: "state" },
          sdk: { aisdk: "@ai-sdk/typesafe-ai", opencodeai: "@opencode/ai/providers/typesafe-ai/decisions" },
        },
      };
    default:
      return undefined;
  }
}

function fullModelHeader(model: ProBroSourceModel, spec: FullModelSpec) {
  const extra: string[] = [];
  if (spec.header !== undefined) extra.push(spec.header.trimEnd());
  if (model.kind === "image") extra.push("# Price: USD per generated image from the ProBro catalog.");
  if (model.kind === "video") extra.push("# Price: USD per second of generated video from the ProBro catalog.");
  if (model.kind === "tts") extra.push("# Price: USD per 1M input characters (ProBro lists USD per 1,000 characters).");
  if (model.kind === "asr") extra.push("# Price: USD per minute of input audio.");
  return extra.length === 0 ? HEADER : `${HEADER}${extra.join("\n")}\n`;
}

function buildFullModel(model: ProBroSourceModel): SyncedV2Model | undefined {
  const spec = FULL_MODEL_SPECS[model.id];
  if (spec === undefined) return undefined;
  const type = spec.type ?? "chat";
  const doc: Record<string, unknown> = {
    schema: 2,
    ...(type === "chat" ? {} : { v2_only: true }),
    ...(type === "chat" ? {} : { type }),
    name: model.name ?? model.id,
    description: model.description ?? `${model.name ?? model.id} available through ProBro.`,
    open_weights: spec.open_weights,
    release_date: spec.release_date,
  };
  const input = spec.modalities?.input ?? categoryTypes(model.inputModalities) ?? ["text"];
  const output = spec.modalities?.output
    ?? (type === "decision" || type === "embedding" ? model.outputModalities : categoryTypes(model.outputModalities))
    ?? (type === "decision" ? ["decision"] : type === "embedding" ? ["embedding"] : type === "chat" ? ["text"] : undefined);
  if (output !== undefined) doc.modalities = { input, output };
  const capabilities = spec.capabilities ?? (type === "chat"
    ? { tools: { supported: model.tools ?? true }, reasoning: model.reasoning === true ? reasoningCapabilityForFull(model) : { supported: false } }
    : type === "decision"
      ? { tools: { supported: false }, reasoning: { supported: false }, structured_output: true, temperature: false, top_p: false, top_k: false }
      : { tools: { supported: false }, reasoning: { supported: false }, temperature: false, top_p: false, top_k: false });
  doc.capabilities = capabilities;
  if (type === "chat") {
    const context = spec.limit?.context ?? model.contextLength;
    const output = Math.min(spec.limit?.output ?? HOST_OUTPUT_CAP, HOST_OUTPUT_CAP, context && context > 0 ? context : HOST_OUTPUT_CAP);
    doc.limit = { ...(context !== undefined ? { context } : {}), output };
  } else if (type === "decision" || type === "embedding") {
    const context = spec.limit?.context ?? model.contextLength;
    doc.limit = { ...(context !== undefined ? { context } : {}), ...(spec.limit?.output !== undefined ? { output: spec.limit.output } : {}) };
  } else {
    doc.limit = spec.limit ?? { context: 0, output: 0 };
  }
  const api = apiFor(model.kind);
  if (api !== undefined) doc.api = api;
  if (spec.noCost !== true) {
    const cost = model.kind === "chat" || model.kind === "decision" || model.kind === "embedding"
      ? tokenCost(model, { output: model.kind !== "embedding" })
      : mediaCost(model);
    if (cost === undefined) return undefined;
    doc.cost = cost;
  }
  return { id: model.id, v2: doc, header: fullModelHeader(model, spec) };
}

function reasoningCapabilityForFull(model: ProBroSourceModel) {
  if (model.id === "blitz-1") return { supported: true, effort: ["none", "low", "high", "xhigh"] };
  if (model.id === "hydra-1-flash") return { supported: true, effort: ["low", "high", "max"] };
  return { supported: true };
}

export function buildProBroModel(model: ProBroSourceModel, existing: ExistingModel | undefined): SyncedV2Model | undefined {
  const full = buildFullModel(model);
  if (full !== undefined) return full;
  const info = resolveProBroBaseModelInfo(model.id, model.name);
  const existingBase = existing?.base_model;
  const base = existingBase !== undefined && rawLabModel(existingBase) !== undefined
    ? existingBase
    : info?.baseModel;
  if (base === undefined) return undefined;
  const raw = rawLabModel(base) as LabInfo | undefined;
  if (raw === undefined) return undefined;
  const type = model.kind === "chat" ? "chat" : model.kind === "tts" ? "speech" : model.kind === "asr" ? "transcription" : model.kind;
  const doc: Record<string, unknown> = {
    schema: 2,
    ...(model.kind === "chat" ? {} : { v2_only: true }),
    base_model: base,
  };
  const name = modelDisplayName(model, base, info?.nameSuffix);
  if (name !== undefined) doc.name = name;
  if (type === "decision") {
    doc.type = "decision";
    setModalities(doc, base, model, ["decision"]);
  } else if (model.kind === "embedding") {
    setModalities(doc, base, model, ["embedding"]);
  } else {
    setModalities(doc, base, model);
  }
  if (model.kind === "chat") {
    const baseCaps = raw.capabilities ?? {};
    const capabilities: Record<string, unknown> = {};
    const baseReasoning = baseCaps.reasoning?.supported;
    if (model.reasoning === true) {
      capabilities.reasoning = reasoningCapability(base);
    } else if (model.reasoning === false && baseReasoning === true) {
      capabilities.reasoning = { supported: false };
    }
    const baseTools = baseCaps.tools?.supported;
    if (model.tools !== undefined && baseTools !== model.tools) {
      capabilities.tools = { supported: model.tools };
    }
    if (baseCaps.top_k === true) capabilities.top_k = false;
    if (Object.keys(capabilities).length > 0) doc.capabilities = capabilities;
  } else if (model.kind === "decision") {
    const baseCaps = raw.capabilities ?? {};
    const capabilities: Record<string, unknown> = {};
    if (baseCaps.tools?.supported !== false) capabilities.tools = { supported: false };
    if (baseCaps.reasoning?.supported !== false) capabilities.reasoning = { supported: false };
    capabilities.structured_output = true;
    for (const key of ["temperature", "top_p", "top_k"] as const) {
      const value = (raw.capabilities as Record<string, unknown> | undefined)?.[key];
      if (value === true) capabilities[key] = false;
    }
    if (Object.keys(capabilities).length > 0) doc.capabilities = capabilities;
  }
  const labLimit = raw.limit ?? {};
  const limit: Record<string, number> = {};
  const hostContext = model.kind === "chat" || model.kind === "decision"
    ? (model.contextLength !== undefined && model.contextLength > 0 ? model.contextLength : labLimit.context)
    : undefined;
  if (hostContext !== undefined && hostContext !== labLimit.context) limit.context = hostContext;
  if (model.kind === "chat") {
    const baseOutput = typeof labLimit.output === "number" && labLimit.output > 0 ? labLimit.output : HOST_OUTPUT_CAP;
    const hostOutput = Math.min(HOST_OUTPUT_CAP, baseOutput, hostContext !== undefined && hostContext > 0 ? hostContext : baseOutput);
    if (hostOutput !== labLimit.output) limit.output = hostOutput;
  } else if (model.kind === "decision") {
    if (labLimit.output !== 0) limit.output = 0;
  }
  if (Object.keys(limit).length > 0) doc.limit = limit;
  if (typeof labLimit.input === "number" && hostContext !== undefined && labLimit.input > hostContext) {
    doc.base_model_omit = ["limit.input"];
  }
  const api = apiFor(model.kind);
  if (api !== undefined) doc.api = api;
  const cost = model.kind === "chat"
    ? tokenCost(model)
    : model.kind === "decision"
      ? tokenCost(model)
      : model.kind === "embedding"
        ? tokenCost(model, { output: false })
        : mediaCost(model);
  if (cost !== undefined) doc.cost = cost;
  // Keep the existing notes when a base model alias changes to the same mapped lab entry.
  const suffixHeader = (model.kind === "chat" || model.kind === "decision") && model.reasoning === true && REASONING_HEADERS[base] !== undefined
    ? `${REASONING_HEADERS[base]}\n`
    : "";
  return {
    id: model.id,
    v2: doc,
    header: `${HEADER}${suffixHeader}`,
  };
}

export const probro = {
  id: "probro",
  name: "ProBro",
  modelsDir: "providers/probro/models",
  authoritativeHeaders: true,
  // The active feeds are the availability source: removed routes are removed on sync.
  deleteMissing: true,
  sourceID(model) {
    return model.id;
  },
  missingModelID(model) {
    return model.id;
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} ProBro active model(s) were not created because no lab base model, full model specification or price could be resolved: `
        + ids.map((id) => `\`${id}\``).join(", "),
    ];
  },
  async fetchModels() {
    return fetchProBroSources();
  },
  parseModels(raw) {
    return parseModels(raw);
  },
  translateModel(model, context) {
    const authored = context.authored(model.id);
    const built = buildProBroModel(model, authored);
    if (built === undefined) return undefined;
    return built;
  },
} satisfies SyncProvider<ProBroSourceModel>;

