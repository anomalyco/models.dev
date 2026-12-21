// IDs are from https://api.cheaperinference.com/public/models. Keep each
// route's own identifier and prices. Only the underlying lab facts are shared.
// Mode-specific IDs follow https://ai-gateway.vercel.sh/v1/models and
// https://api.venice.ai/api/v1/models?type=video. Never drop an arbitrary
// provider prefix or quality suffix to guess at a new model.
export const videoBases: Record<string, string> = {
  "kling-4.0": "kuaishou/kling-v4.0",
  "kling-4.0-flash": "kuaishou/kling-v4.0-flash",
  // Kling O3 is Video 3.0 Omni (https://fal.ai/kling-3).
  "kling-o3-4k": "kuaishou/kling-v3.0-omni",
  "kling-v2.5-turbo-i2v": "kuaishou/kling-v2.5-turbo",
  "kling-v2.5-turbo-t2v": "kuaishou/kling-v2.5-turbo",
  "kling-v2.6-i2v": "kuaishou/kling-v2.6",
  "kling-v2.6-motion-control": "kuaishou/kling-v2.6",
  "kling-v2.6-t2v": "kuaishou/kling-v2.6",
  "kling-v3-turbo": "kuaishou/kling-v3.0-turbo",
  // The default quote uses Pro mode, as in providers/klingai/models/kling-3.0.toml.
  "kling-v3.0-i2v": "kuaishou/kling-v3.0-pro",
  "kling-v3.0-motion-control": "kuaishou/kling-v3.0-pro",
  "kling-v3.0-t2v": "kuaishou/kling-v3.0-pro",
  "longcat": "meituan/longcat-video",
  "longcat-distilled": "meituan/longcat-video",
  "ltx-2-v2.3-fast": "lightricks/ltx-2.3-fast",
  "ltx-2-v2.3-full": "lightricks/ltx-2.3",
  "runway-gen4-turbo": "runway/gen-4-turbo",
  "seedance-v1.0-pro": "bytedance-seed/seedance-1.0-pro",
  "seedance-v1.0-pro-fast": "bytedance-seed/seedance-1.0-pro-fast",
  // NVIDIA Cosmos Predict T2V https://qubax.ai/models/uncensored-cosmos-predict
  "uncensored-cosmos-predict": "nvidia/cosmos-predict",
  "uncensored-seedance-2.0": "bytedance-seed/seedance-2.0",
  "uncensored-seedance-2.0-fast": "bytedance-seed/seedance-2.0-fast",
  "uncensored-wan-2.2-ultra-fast": "alibaba/wan2.2",
  "uncensored-wan-2.7": "alibaba/wan2.7",
  "venice-kling-v4": "kuaishou/kling-v4.0",
  "venice-kling-v4-flash": "kuaishou/kling-v4.0-flash",
  "venice-minimax-h3": "minimax/MiniMax-H3",
  "venice-minimax-h3-enhanced": "minimax/MiniMax-H3",
  "venice-minimax-h3-max": "minimax/MiniMax-H3-Max",
  "venice-pixverse-c1": "pixverse/pixverse-c1",
  "venice-runway-gen4-5-text": "runway/gen-4.5",
  "venice-seedance-2.5": "bytedance-seed/seedance-2.5",
  "venice-wan-3.0": "alibaba/wan3.0-video",
  "venice-wan-3.0-prime": "alibaba/wan3.0-video-prime",
  "wan-2.5-preview": "alibaba/wan2.5-preview",
  "wan-2.7": "alibaba/wan2.7",
  // Video route https://nano-gpt.com/models/video/alibaba/wan-2.7/image-to-video-pro
  "wan-2.7-pro": "alibaba/wan2.7",
  "wan-v2.5-t2v-preview": "alibaba/wan2.5-preview",
  "wan-v2.6-i2v": "alibaba/wan2.6",
  "wan-v2.6-i2v-flash": "alibaba/wan2.6",
  "wan-v2.6-r2v": "alibaba/wan2.6",
  "wan-v2.6-r2v-flash": "alibaba/wan2.6",
  "wan-v2.6-t2v": "alibaba/wan2.6",
  "wan-v2.7-r2v": "alibaba/wan2.7",
  "wan-v2.7-t2v": "alibaba/wan2.7",
  "wan-v3.0-video": "alibaba/wan3.0-video",
  "wan-v3.0-video-prime": "alibaba/wan3.0-video-prime",
};
