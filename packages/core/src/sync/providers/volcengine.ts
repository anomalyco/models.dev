import { z } from "zod";

import type { ExistingModel, SyncProvider, SyncedModel } from "../index.js";

const MODELS_ENDPOINT = "https://ark.volcengine.com/region:cn-beijing/docs/model-list.md";
const Docs = z.object({ models: z.string() });
type LimitName = "context" | "input" | "output";
export type VolcengineModel = {
  id: string;
  tools: boolean;
  structured: boolean;
  reasoning: boolean;
  // "stopped": a tag saying new purchases have stopped or the model is offline now.
  // "offline-soon": 即将下线, a retirement that is announced but not yet in effect.
  lifecycle: "active" | "offline-soon" | "stopped";
  offlineDate?: string;
  limits: Partial<Record<LimitName, string>>;
};

function plain(value: string) {
  return value.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<br\s*\/?\s*>/gi, " ").replace(/[*`]/g, "").trim();
}

// Select the text-generation section and all its subsections, independently
// of the document's heading depth. Other model types are outside this sync.
function textModels(markdown: string) {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => {
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    return heading !== null && plain(heading[2]!) === "文本生成能力";
  });
  if (start < 0) throw new Error("Volcengine docs are missing the text generation section");
  const level = lines[start]!.match(/^#+/)![0].length;
  let end = start + 1;
  for (; end < lines.length; end++) {
    const heading = lines[end]!.match(/^(#{1,6})\s/);
    if (heading !== null && heading[1]!.length <= level) break;
  }
  return lines.slice(start + 1, end).join("\n");
}

function cells(line: string) {
  return line.trim().replace(/\\\s*$/, "").split(/(?<!\\)\|/).slice(1, -1).map((value) => value.trim());
}

// Join the public Markdown's physical continuation rows before interpreting
// headers and model rows. A changed table shape fails before any file writes.
function tables(markdown: string) {
  const result: Array<{ header: string[]; rows: string[][] }> = [];
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.trim().startsWith("|")) continue;
    const rows: string[][] = [];
    while (i < lines.length && lines[i]!.trim().startsWith("|")) {
      let line = lines[i++]!;
      const row = cells(line);
      while (/\\\s*$/.test(line)) {
        line = lines[i++] ?? "";
        const continuation = cells(line);
        if (!line.trim().startsWith("|") || continuation.length !== row.length) {
          throw new Error("Volcengine docs have an invalid table continuation");
        }
        for (let column = 0; column < row.length; column++) {
          row[column] = `${row[column]} ${continuation[column]}`.trim();
        }
      }
      rows.push(row);
    }
    i--;
    const [header, separator, ...body] = rows;
    if (header === undefined || separator === undefined
      || separator.length !== header.length
      || separator.some((value) => !/^:?-+:?$/.test(value))) {
      throw new Error("Volcengine docs have an invalid table separator");
    }
    if (body.some((row) => row.length !== header.length)) {
      throw new Error("Volcengine docs have an invalid table row");
    }
    result.push({ header, rows: body });
  }
  return result;
}

function limit(label: string, value: string) {
  // Capture the entire displayed token, including unknown units. Matching
  // only a numeric prefix would silently turn a future "1M" into one token.
  return value.match(new RegExp(`${label}[^:：]*[:：]\\s*([^\\s]+(?:\\s+[a-zA-Z][a-zA-Z0-9]*)?)`))?.[1]?.replace(/\s/g, "");
}

const STOPPED = /已停止新购|停止新购|停止售卖|已停售|已下线/;
const OFFLINE_SOON = /即将下线/;

function lifecycle(cell: string): Pick<VolcengineModel, "lifecycle" | "offlineDate"> {
  const state = STOPPED.test(cell) ? "stopped" : OFFLINE_SOON.test(cell) ? "offline-soon" : "active";
  const date = state === "active" ? undefined : cell.match(/\d{4}-\d{1,2}-\d{1,2}/)?.[0];
  return { lifecycle: state, ...(date === undefined ? {} : { offlineDate: date }) };
}

export function parseVolcengineModels(raw: unknown): VolcengineModel[] {
  const docs = Docs.parse(raw);
  const found = tables(textModels(docs.models));
  if (found.length === 0) throw new Error("Volcengine docs have no text generation model tables");
  const ids = new Set<string>();
  const models: VolcengineModel[] = [];
  for (const table of found) {
    if (table.header.length !== 4 || !plain(table.header[0]!).includes("模型 ID")
      || plain(table.header[1]!) !== "能力支持" || !plain(table.header[2]!).includes("长度限制")) {
      throw new Error("Volcengine docs have unsupported model table columns");
    }
    for (const row of table.rows) {
      const id = row[0]!.match(/^\[([a-z0-9][a-z0-9.-]*)\]\(https:\/\//)?.[1];
      if (id === undefined || ids.has(id)) throw new Error("Volcengine docs have an invalid or duplicate model ID");
      ids.add(id);
      if (/白名单|邀测|限量开放|申请开通/.test(row[0]!)) continue;
      const limits = plain(row[2]!);
      models.push({
        id,
        tools: /工具调用/.test(row[1]!),
        structured: /结构化输出/.test(row[1]!),
        reasoning: /深度思考/.test(row[1]!),
        ...lifecycle(row[0]!),
        limits: {
          context: limit("上下文窗口", limits),
          input: limit("最大输入", limits),
          output: limit("最大(?:输出|回答)", limits),
        },
      });
    }
  }
  if (models.length === 0) throw new Error("Volcengine docs have an empty public text generation inventory");
  return models;
}

export async function fetchVolcengineModels(fetcher: typeof fetch = fetch) {
  const response = await fetcher(MODELS_ENDPOINT);
  if (!response.ok) throw new Error(`Volcengine docs request failed: ${response.status} ${response.statusText}`);
  return { models: await response.text() };
}

// The docs use k for both decimal and binary token counts across models. An
// exact integer is usable directly; a k display is usable only when it matches
// the already-curated precise value for this model or its same-family peer.
function tokens(display: string | undefined, known: number | undefined) {
  if (display === undefined) return undefined;
  const match = display.match(/^(\d[\d,_]*(?:\.\d+)?)([kK])?$/);
  if (match === null) return undefined;
  const number = Number(match[1]!.replace(/[,_]/g, ""));
  if (match[2] !== undefined) {
    return known !== undefined && (number * 1_000 === known || number * 1_024 === known) ? known : undefined;
  }
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function documentedLimits(model: VolcengineModel, known: ExistingModel | undefined) {
  const values = Object.fromEntries((["context", "input", "output"] as const).map((key) => [
    key, tokens(model.limits[key], known?.limit?.[key]),
  ]));
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<NonNullable<ExistingModel["limit"]>>;
}

// The model list has no prices, so a new ID can't become a complete file:
// skipCreates reports it through the missing-model issue workflow instead.
export const volcengine = {
  id: "volcengine",
  name: "Volcengine Ark",
  modelsDir: "providers/volcengine/models",
  skipCreates: true,
  deleteMissing: false,
  // Models on their way out are not worth a missing-model issue.
  sourceID(model) { return model.lifecycle === "active" ? model.id : undefined; },
  skippedNotice(ids) {
    return ids.length === 0 ? [] : [
      `Volcengine models missing from the catalog (the model list has no prices, so they need manual entries): ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  missingNotice(paths) {
    return paths.length === 0 ? [] : [`Volcengine retained local models absent from the public text generation tables: ${paths.join(", ")}`];
  },
  fetchModels: fetchVolcengineModels,
  parseModels: parseVolcengineModels,
  translateModel(model, context) {
    const authored = context.authored(model.id);
    if (authored === undefined) return undefined;
    const existing = context.existing(model.id);
    const limits = documentedLimits(model, existing);
    const changes = Object.fromEntries(Object.entries(limits).filter(([key, value]) => existing?.limit?.[key as LimitName] !== value));
    const unresolved = Object.entries(model.limits).filter(([key, value]) => value !== undefined && limits[key as LimitName] === undefined);
    return {
      id: model.id,
      model: {
        ...authored,
        ...(model.tools && existing?.tool_call !== true ? { tool_call: true } : {}),
        ...(model.structured && existing?.structured_output !== true ? { structured_output: true } : {}),
        // Only a tag saying the model is stopped now deprecates it. The file's own status is never cleared.
        ...(model.lifecycle === "stopped" ? { status: "deprecated" } : {}),
        ...(Object.keys(changes).length > 0 ? { limit: { ...authored.limit, ...changes } } : {}),
      } as SyncedModel,
      notices: [
        ...(unresolved.length === 0 ? [] : [`Volcengine ${model.id}: retained precise limits for ambiguous documentation values (${unresolved.map(([key, value]) => `${key}=${value}`).join(", ")}).`]),
        ...(model.reasoning === Boolean(existing?.reasoning) ? [] : [`Volcengine ${model.id}: documentation reasoning=${model.reasoning} differs from curated reasoning=${Boolean(existing?.reasoning)}; manually review this model's host reasoning controls. Existing controls were retained.`]),
        ...(model.lifecycle !== "offline-soon" || existing?.status === "deprecated" ? [] : [`Volcengine ${model.id}: tagged 即将下线 (going offline soon${model.offlineDate === undefined ? ", no date in the model list" : ` on ${model.offlineDate}`}); status left unchanged. Check https://ark.volcengine.com/region:cn-beijing/docs/model-deprecation-notice.md for the stop-sale (EOM) date.`]),
      ],
    };
  },
} satisfies SyncProvider<VolcengineModel>;
