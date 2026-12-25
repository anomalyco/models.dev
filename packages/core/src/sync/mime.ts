import { rawLabModel } from "./providers/openrouter.js";

/** The kind a v2 MIME type belongs to, as v1 names it: `image/png` is `image`, `application/pdf` is `pdf`. */
export function mimeKind(item: string) {
  return item === "application/pdf" ? "pdf" : item.split("/")[0]!;
}

/**
 * Maps each generic kind in a v2 input list (`image`) to exact MIME types: the host's documented types for that
 * kind when it has them, else the lab's entries of that kind. Exact entries already listed are kept, and a kind
 * neither the host nor the lab spells out stays generic.
 */
export function exactInputTypes(baseModel: string | undefined, host: Partial<Record<string, string[]>> = {}) {
  const lab = baseModel === undefined
    ? []
    : ((rawLabModel(baseModel)?.modalities as { input?: string[] } | undefined)?.input ?? []);
  return (values: string[] | undefined) => values?.flatMap((value) => {
    if (value === "text" || value.includes("/")) return [value];
    const exact = host[value] ?? lab.filter((item) => item.includes("/") && mimeKind(item) === value);
    return exact.length > 0 ? exact : [value];
  });
}
