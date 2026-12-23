export type LimitEntry = {
  file: string;
  limit?: { context?: number; input?: number; output?: number };
  modalities?: { output?: readonly string[] };
};

export type LimitProvider = {
  models: Record<
    string,
    {
      type?: string;
      limit?: { context?: number; input?: number; output?: number };
      modalities?: { output?: readonly string[] };
    }
  >;
};

const NON_TEXT_TYPES = new Set(["decision", "embedding", "reranking"]);

// Collects resolved limits across both v2 and v1 catalogs, using v2 when a
// model appears in both and falling back to v1 for models only published there
// (such as `v1_only = true` models or legacy v1-only providers).
export function providerLimitEntries(
  v1: Record<string, LimitProvider>,
  v2: Record<string, LimitProvider>,
): LimitEntry[] {
  return [
    ...Object.entries(v2).flatMap(([providerID, provider]) =>
      Object.entries(provider.models).map(([id, model]) => ({
        file: `providers/${providerID}/models/${id}.toml`,
        limit: model.limit,
        modalities: model.modalities,
      })),
    ),
    ...Object.entries(v1).flatMap(([providerID, provider]) => {
      const v2Models = v2[providerID]?.models;
      return Object.entries(provider.models).flatMap(([id, model]) => {
        if (v2Models !== undefined && id in v2Models) return [];
        return [
          {
            file: `providers/${providerID}/models/${id}.toml`,
            limit: model.limit,
            modalities:
              model.type !== undefined && NON_TEXT_TYPES.has(model.type)
                ? { output: [model.type] }
                : model.modalities,
          },
        ];
      });
    }),
  ];
}

// Output and input are carved out of the context window, so neither can exceed it.
// Only checked when both values are set and the context is positive, and only for
// models that output text: speech, image, video and embedding models report audio,
// image or vector limits that are independent of the text window.
export function limitErrors(entries: LimitEntry[]): string[] {
  return entries.flatMap(({ file, limit, modalities }) => {
    const context = limit?.context;
    if (context === undefined || context <= 0) return [];
    if (modalities?.output !== undefined && !modalities.output.includes("text")) return [];
    return (["output", "input"] as const).flatMap((field) => {
      const value = limit?.[field];
      if (value === undefined || value <= context) return [];
      return [`${file}: limit.${field} (${value}) is larger than limit.context (${context})`];
    });
  });
}
