import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { AuthoredModelV2, ReasoningFieldV2, ReasoningSupportV2 } from "../../schema-v2.js";

type Quote = {
  id: string;
  features: string[];
  provider_name?: string | null;
  supports_reasoning: boolean;
  reasoning_capability_mode?: string | null;
};

type Controls = {
  reasoning: ReasoningSupportV2;
  field?: ReasoningFieldV2;
  header: string;
};

// The provider's wire ID can differ from the lab's canonical filename. Check
// base_model when reading these aliases: a moving ID may later be retargeted.
const sources: Record<string, string> = {
  "reflection/beam-1.0-501b-a23b": "reflection/Beam-1.0-501B-A23B",
  "anthropic/claude-sonnet-4-5": "concentrate/claude-sonnet-4-5",
  "cohere/command-a-plus-05-2026": "openrouter/cohere/command-a-plus",
  "deepseek/deepseek-v3.1": "concentrate/deepseek-v3-1",
  "deepseek/deepseek-v4-flash": "commandcode/deepseek/deepseek-v4-flash",
  "deepseek/deepseek-v4-pro": "commandcode/deepseek/deepseek-v4-pro",
  "deepseek/deepseek-v4-flash-vision-exp": "opencode/deepseek-v4-flash-vision-exp",
  "deepseek/deepseek-v4-flash-0731": "opencode/deepseek-v4-flash",
  "deepseek/deepseek-v4-pro-0813": "deepseek/deepseek-v4-pro",
  "deepseek/deepseek-v4.1-flash": "alibaba/deepseek-v4.1-flash",
  "deepseek/deepseek-v4.1-flash-1017": "alibaba/deepseek-v4.1-flash-1017",
  "deepseek/deepseek-v4.1-flash-1214": "deepseek/deepseek-flash",
  "recursive/flint-v1.1": "opencode/flint-v1.1-free",
  "mindlab/macaron-v1-tall": "alibaba/mindlab/macaron-v1-tall",
  "mindlab/macaron-v1-venti": "novita-ai/mindai/macaron-v1-venti",
  "liquid/lfm2.5-24b-a2b": "openrouter/liquid/lfm-2.5-24b-a2b",
  "bytedance-seed/seed-2.1-turbo": "openrouter/bytedance-seed/seed-2-1-turbo",
  "elorian-labs/glimpse-1.0": "openrouter/elorian/glimpse",
  "xai/grok-4.1-fast-reasoning": "poe/xai/grok-4.1-fast-reasoning",
  "xai/grok-code-fast-1": "helicone/grok-code-fast-1",
  "xai/grok-4": "poe/xai/grok-4",
  "alibaba/qwen3-vl-30b-a3b-thinking": "qiniu-ai/qwen3-vl-30b-a3b-thinking",
  "abliteration-ai/abliteration-abliterated-model-large-flash": "venice/abliteration-abliterated-model-large-flash",
  "abliteration-ai/abliteration-abliterated-model-large-flash-v2": "venice/abliteration-abliterated-model-large-flash-v2",
  "abliteration-ai/abliteration-abliterated-model-large-v2": "venice/abliteration-abliterated-model-large-v2",
  "xai/grok-4.20-multi-agent-beta": "kilo/x-ai/grok-4.20-multi-agent-beta",
  "xai/grok-4.20-reasoning-beta": "kilo/x-ai/grok-4.20-reasoning-beta",
  "olafangensan/glm-4.7-flash-heretic": "venice/olafangensan-glm-4.7-flash-heretic",
  "dealignai/deepseek-v4.1-flash-1017-uncensored": "venice/deepseek-v4-1-flash-1017-uncensored",
  "dealignai/deepseek-v4.1-flash-uncensored": "venice/deepseek-v4-1-flash-uncensored",
  "dealignai/glm-5.3-flash-uncensored": "venice/glm-5-3-flash-uncensored",
  "venice/qwen3.6-plus-uncensored": "venice/qwen-3-6-plus",
};

const slugs: Record<string, string> = {
  alibaba: "qwen", xai: "x-ai", mistral: "mistralai", zhipuai: "z-ai",
};

function togglePath(lab: string, id: string, source: string) {
  if (lab === "anthropic") {
    if (id === "claude-haiku-5-5") return "thinking.type = adaptive|disabled (disable at high effort or lower)";
    return source.match(/^# Toggle: (thinking\.type = [a-z|]+)/m)?.[1];
  }
  if (lab === "alibaba") return "enable_thinking = true|false";
  if (lab === "minimax") return "thinking.type = adaptive|disabled";
  if (["deepseek", "zhipuai", "moonshotai", "xiaomi"].includes(lab)) return "thinking.type = enabled|disabled";
  if (lab === "sakana") return "chat_template_kwargs.thinking = true|false";
  if (lab === "google" && id.startsWith("gemini-2.5-")) return "providerOptions.google.thinkingConfig.thinkingBudget = 0 (off)";
  // The gateway accepts the portable reasoning.enabled spelling. A false
  // value is translated to reasoning_effort=none on OpenAI-compatible routes.
  if (["cohere", "google", "elorian-labs", "tencent", "inclusionai", "meituan", "nvidia", "bytedance-seed"].includes(lab)) {
    return "reasoning.enabled = true|false";
  }
}

export function controls(base: string, root: string, row: Quote): Controls | undefined {
  if (!row.supports_reasoning && (row.reasoning_capability_mode === "manual" || !row.features.includes("reasoning"))) {
    return { reasoning: { supported: false }, header: "" };
  }
  if (!/^[\w-]+\/[\w][\w.-]*$/.test(base) || !/^[\w][\w.-]*$/.test(row.id)) return;
  const [lab, id] = base.split("/");
  if (!lab || !id) return;
  const slug = slugs[lab] ?? lab;
  // Prefer native controls. Older models only survive on relays, whose
  // matching chat entries are evidence of effort levels, not wire syntax.
  const sourceId = base === "minimax/MiniMax-M3" && row.id === "minimax-m3-preview"
    ? "venice/minimax-m3-preview" : sources[base];
  const candidates = [
    sourceId, base, `openrouter/${slug}/${id}`, `vercel/${base}`,
    `openrouter/${slug}/${row.id}`, `vercel/${lab}/${row.id}`, `kilo/${slug}/${row.id}`,
    `edenai/${id}`, `concentrate/${row.id}`, `venice/${row.id}`,
  ];
  for (const key of new Set(candidates)) {
    if (!key) continue;
    const relative = "providers/" + key.replace("/", "/models/") + ".toml";
    const file = path.join(root, relative);
    if (!existsSync(file)) continue;
    const source = readFileSync(file, "utf8");
    const peer = Bun.TOML.parse(source) as Partial<AuthoredModelV2>;
    const exact = key === sourceId || key === base || key.endsWith("/" + base);
    if (peer.base_model ? peer.base_model !== base : !exact) continue;
    const reasoning = peer.capabilities?.reasoning;
    if (!reasoning?.supported) continue;
    let header = `# Reasoning controls: ${relative}\n`;
    if (reasoning.toggle) {
      const toggle = togglePath(lab, id, source);
      if (!toggle) continue;
      header += `# Toggle: ${toggle}\n`;
    }
    if (reasoning.budget) {
      // Budgets are route-specific. Never borrow a peer's max_tokens or
      // reasoning budget for a relay that only exposes graded effort.
      const budget = lab === "anthropic" ? "thinking.budget_tokens"
        : lab === "alibaba" ? "thinking_budget"
        : lab === "google" && id.startsWith("gemini-2.5-") ? "providerOptions.google.thinkingConfig.thinkingBudget"
        : undefined;
      if (budget) header += `# Budget: ${budget}\n`;
      else {
        if (!reasoning.toggle && !reasoning.effort?.length) continue;
        delete reasoning.budget;
        if (reasoning.default?.type === "budget") delete reasoning.default;
      }
    }
    // Only carry replay fields from native APIs. Cheaper Inference also
    // documents the reasoning_content replay requirement for DeepSeek.
    const field = lab === "deepseek" && id.startsWith("deepseek-v4") ? "reasoning_content"
      : key.startsWith(lab + "/") ? peer.api?.["chat-completions"]?.compatibility?.reasoning_field
      : undefined;
    return { reasoning, field, header };
  }
}
