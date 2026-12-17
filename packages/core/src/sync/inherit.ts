import { formatModelV2 } from "../model-file-v2.js";
import { costConditions, namesBatch, type CostV2, type CostWhenV2 } from "../schema-v2.js";

type Doc = Record<string, unknown>;
type Lab = Record<string, unknown>;

// Hand-set capabilities a catalog API rarely states. A model the sync creates starts with none of them, so it would
// publish less than its predecessor on the same host. Reasoning controls, limits and prices are model-specific and
// never copied; batch support comes with the predecessor's batch multiplier, a factor on the new model's own prices,
// but not from a predecessor whose batch price also overrides prices, which are its own.
const CAPABILITY_KEYS = ["system_updates", "effort_updates", "structured_output", "cache", "prompt_cache_key", "store", "stream_usage"];
const TOOL_KEYS = ["updates", "strict", "choice", "search", "freeform", "async"];

const INHERITED_NOTE = "# Capabilities the catalog doesn't state";

/**
 * A provider that rewrites headers on every run keeps the note naming the predecessor a file's capabilities came
 * from, so the run after a model is created doesn't drop it.
 */
export function keepInheritedNote(existingHeader: string | undefined, header: string) {
  const note = existingHeader?.split("\n").find((line) => line.startsWith(INHERITED_NOTE));
  if (note === undefined || header.includes(note)) return header;
  return `${header}${note}\n`;
}

const isRecord = (value: unknown): value is Doc => typeof value === "object" && value !== null && !Array.isArray(value);
// A file without API tables uses the provider's default API, the same list as a lone table for that protocol.
const apiKeys = (doc: Doc, defaultProtocol?: string) =>
  isRecord(doc.api) ? Object.keys(doc.api).sort().join("+") : (defaultProtocol ?? "");

// A file's lab model: its base_model's, or for a full file without one (a lab hosting its own model), the one lab
// model with the file's ID. A full file with no lab model of its ID is a host's own alias, variant or fine-tune.
function labModel(path: string, doc: Doc, labs: Record<string, Lab>): Lab | undefined {
  if (typeof doc.base_model === "string") return labs[doc.base_model];
  const id = path.replace(/\.toml$/, "").split("/").pop();
  const matches = Object.keys(labs).filter((key) => key.split("/").pop() === id);
  return matches.length === 1 ? labs[matches[0]!] : undefined;
}

const modelType = (lab: Lab | undefined) => (typeof lab?.type === "string" ? lab.type : "chat");

/**
 * The same host's previous model in the family: an existing file (a base_model file, or a full file of a lab model)
 * whose model has the new model's family and type and an earlier release date. The latest such release with the
 * same API tables wins; without one, the latest release with other API tables, from which only the mid-conversation
 * flags of the tables both files list are copied.
 */
export function findPredecessor(
  doc: Doc,
  existing: Iterable<[string, Doc]>,
  labs: Record<string, Lab>,
  defaultProtocol?: string,
): { path: string; doc: Doc } | undefined {
  const base = typeof doc.base_model === "string" ? labs[doc.base_model] : undefined;
  const family = base?.family;
  const date = base?.release_date;
  if (typeof family !== "string" || typeof date !== "string") return undefined;
  type Best = { path: string; doc: Doc; date: string };
  let same: Best | undefined;
  let other: Best | undefined;
  // On the same date, the shorter ID is the base model rather than a variant (`gpt-6.1-sol` over `gpt-6.1-sol-fast`).
  const better = (best: Best | undefined, path: string, candidateDate: string) =>
    best === undefined || candidateDate > best.date || (candidateDate === best.date && path.length < best.path.length);
  for (const [path, candidate] of existing) {
    if (candidate.base_model === doc.base_model) continue;
    const lab = labModel(path, candidate, labs);
    const candidateDate = lab?.release_date;
    if (lab?.family !== family || typeof candidateDate !== "string" || candidateDate >= date) continue;
    if (modelType(lab) !== modelType(base)) continue;
    if (apiKeys(candidate, defaultProtocol) === apiKeys(doc, defaultProtocol)) {
      if (better(same, path, candidateDate)) same = { path, doc: candidate, date: candidateDate };
    } else if (better(other, path, candidateDate)) {
      other = { path, doc: candidate, date: candidateDate };
    }
  }
  const best = same ?? other;
  return best === undefined ? undefined : { path: best.path, doc: best.doc };
}

// A file whose top-level tools table states `supported = false` takes no tool details (the schema rejects them there).
const noTools = (doc: Doc) => isRecord(doc.capabilities) && isRecord(doc.capabilities.tools) && doc.capabilities.tools.supported === false;

const apiNames = (doc: Doc, defaultProtocol?: string) =>
  isRecord(doc.api) ? Object.keys(doc.api) : defaultProtocol === undefined ? [] : [defaultProtocol];

// A mid-conversation flag's value on one of a file's APIs: the API table's, else the top-level one.
function flagOn(doc: Doc, protocol: string, key: string): unknown {
  const table = isRecord(doc.api) && isRecord(doc.api[protocol]) ? doc.api[protocol] : {};
  const caps = isRecord(table.capabilities) ? table.capabilities : {};
  const top = isRecord(doc.capabilities) ? doc.capabilities : {};
  if (key === "tools.updates") {
    const own = isRecord(caps.tools) ? caps.tools.updates : undefined;
    return own ?? (isRecord(top.tools) ? top.tools.updates : undefined);
  }
  return caps[key] ?? top[key];
}

/**
 * Copies a predecessor's mid-conversation flags for the APIs both files list, when their API tables differ. A flag
 * goes on the new file's API table, or at its top level when the new file has no API tables (its one API is the
 * provider's default).
 */
function inheritSharedFlags(doc: Doc, predecessor: Doc, defaultProtocol: string | undefined, unsupported: string[]): string[] {
  const added: string[] = [];
  const from = apiNames(predecessor, defaultProtocol);
  const shared = apiNames(doc, defaultProtocol).filter((protocol) => from.includes(protocol));
  const topLevel = !isRecord(doc.api);
  for (const protocol of shared) {
    for (const key of ["system_updates", "effort_updates", "tools.updates"]) {
      const value = flagOn(predecessor, protocol, key);
      if (value === undefined || flagOn(doc, protocol, key) !== undefined || unsupported.includes(`capabilities.${key}`)) continue;
      if (key === "tools.updates" && noTools(doc)) continue;
      const apis = doc.api as Doc;
      if (!topLevel && !isRecord(apis[protocol])) apis[protocol] = {};
      const table = (topLevel ? doc : apis[protocol]) as Doc;
      const caps = (isRecord(table.capabilities) ? table.capabilities : (table.capabilities = {})) as Doc;
      if (key === "tools.updates") {
        const tools = (isRecord(caps.tools) ? caps.tools : (caps.tools = {})) as Doc;
        // A provider file's top-level tools table needs `supported`.
        if (topLevel && tools.supported === undefined) {
          const own = isRecord(predecessor.capabilities) && isRecord(predecessor.capabilities.tools) ? predecessor.capabilities.tools.supported : undefined;
          tools.supported = own ?? true;
        }
        tools.updates = structuredClone(value);
      } else {
        caps[key] = structuredClone(value);
      }
      added.push(topLevel ? `capabilities.${key}` : `api.${protocol}.capabilities.${key}`);
    }
  }
  return added;
}

/** Copies the predecessor's hand-set capabilities the new file doesn't state. Returns the keys it added. */
/** `reasons`: the new model's resolved reasoning; only a reasoning model takes the predecessor's reasoning field. */
/** `unsupported`: capability paths the catalog states the new model lacks, which are never copied. */
export function inheritCapabilities(
  doc: Doc,
  predecessor: Doc,
  defaultProtocol?: string,
  reasons = false,
  unsupported: string[] = [],
): string[] {
  if (apiKeys(predecessor, defaultProtocol) !== apiKeys(doc, defaultProtocol)) {
    return inheritSharedFlags(doc, predecessor, defaultProtocol, unsupported);
  }
  const added: string[] = [];
  const from = isRecord(predecessor.capabilities) ? predecessor.capabilities : {};
  const to = (isRecord(doc.capabilities) ? doc.capabilities : (doc.capabilities = {})) as Doc;
  for (const key of CAPABILITY_KEYS) {
    if (from[key] !== undefined && to[key] === undefined && !unsupported.includes(`capabilities.${key}`)) {
      to[key] = structuredClone(from[key]);
      added.push(`capabilities.${key}`);
    }
  }
  const cost = isRecord(doc.cost) ? doc.cost : {};
  const batchRules = (isRecord(predecessor.cost) && Array.isArray(predecessor.cost.multipliers) ? predecessor.cost.multipliers : [])
    .filter((rule) => isRecord(rule) && isRecord(rule.when) && namesBatch(rule.when as CostWhenV2));
  const ownRules = Array.isArray(cost.multipliers) ? cost.multipliers : [];
  if (
    from.batch === true && to.batch === undefined && batchRules.length > 0 && !unsupported.includes("capabilities.batch")
    && costConditions(predecessor.cost as CostV2).filter(namesBatch).length === batchRules.length
    && !ownRules.some((rule) => isRecord(rule) && isRecord(rule.when) && namesBatch(rule.when as CostWhenV2))
  ) {
    to.batch = true;
    doc.cost = { ...cost, multipliers: [...ownRules, ...structuredClone(batchRules)] };
    added.push("capabilities.batch");
  }
  if (isRecord(from.tools) && !noTools(doc)) {
    const tools = (isRecord(to.tools) ? to.tools : (to.tools = {})) as Doc;
    for (const key of TOOL_KEYS) {
      if (from.tools[key] !== undefined && tools[key] === undefined) {
        tools[key] = structuredClone(from.tools[key]);
        added.push(`capabilities.tools.${key}`);
      }
    }
    if (Object.keys(tools).length === 0) delete to.tools;
    // A provider file's tools table needs `supported`; one started here to hold copied details takes the predecessor's.
    else if (tools.supported === undefined && from.tools.supported !== undefined) tools.supported = from.tools.supported;
  }
  const fromApis = isRecord(predecessor.api) ? predecessor.api : {};
  const toApis = isRecord(doc.api) ? doc.api : {};
  for (const [name, table] of Object.entries(fromApis)) {
    // The field a host reads earlier turns' reasoning back from is a property of the host's serving stack, which a
    // catalog doesn't state, and a model trained on its own past reasoning loses it when a client doesn't send it.
    const field = isRecord(table) && isRecord(table.compatibility) ? table.compatibility.reasoning_field : undefined;
    if (reasons && field !== undefined && (name in toApis || (doc.api === undefined && name === defaultProtocol))) {
      const target = (isRecord(toApis[name]) ? toApis[name] : {}) as Doc;
      const compatibility = (isRecord(target.compatibility) ? target.compatibility : (target.compatibility = {})) as Doc;
      if (compatibility.reasoning_field === undefined) {
        compatibility.reasoning_field = field;
        doc.api = { ...toApis, [name]: target };
        added.push(`api.${name}.compatibility.reasoning_field`);
      }
    }
  }
  for (const [name, table] of Object.entries(fromApis)) {
    const target = toApis[name];
    if (!isRecord(table) || !isRecord(table.capabilities) || !isRecord(target)) continue;
    const caps = (isRecord(target.capabilities) ? target.capabilities : (target.capabilities = {})) as Doc;
    for (const [key, value] of Object.entries(table.capabilities)) {
      if (key === "tools" && isRecord(value)) {
        if (noTools(doc)) continue;
        const tools = (isRecord(caps.tools) ? caps.tools : (caps.tools = {})) as Doc;
        for (const [toolKey, toolValue] of Object.entries(value)) {
          if (tools[toolKey] === undefined) {
            tools[toolKey] = structuredClone(toolValue);
            added.push(`api.${name}.capabilities.tools.${toolKey}`);
          }
        }
      } else if (caps[key] === undefined) {
        caps[key] = structuredClone(value);
        added.push(`api.${name}.capabilities.${key}`);
      }
    }
    if (Object.keys(caps).length === 0) delete target.capabilities;
  }
  return added;
}

const FLAG_PATTERN = /system_updates|effort_updates|tools\.updates|Mid-conversation/;

/**
 * For a module that rebuilds a whole file from its catalog: the existing file's mid-conversation flags and API-table
 * capabilities, which no catalog states, carried into the rebuilt file where it doesn't state them, and the existing
 * header lines that source them (with their indented continuation lines) carried into the rebuilt header.
 */
export function keepAuthoredFlags(doc: Doc, current: Doc | undefined, header = "", currentHeader = ""): { doc: Doc; header: string } {
  if (current === undefined) return { doc, header };
  const from = isRecord(current.capabilities) ? current.capabilities : {};
  const to = isRecord(doc.capabilities) ? doc.capabilities : {};
  let carried = false;
  for (const key of ["system_updates", "effort_updates"]) {
    if (from[key] !== undefined && to[key] === undefined) {
      to[key] = structuredClone(from[key]);
      carried = true;
    }
  }
  const tools = isRecord(to.tools) ? to.tools : undefined;
  // Tools the rebuilt file says are unsupported take no tool changes.
  if (isRecord(from.tools) && from.tools.updates !== undefined && tools?.updates === undefined && tools?.supported !== false) {
    to.tools = { supported: tools?.supported ?? from.tools.supported ?? true, ...tools, updates: structuredClone(from.tools.updates) };
    carried = true;
  }
  if (Object.keys(to).length > 0) doc.capabilities = to;
  const fromApis = isRecord(current.api) ? current.api : {};
  const toApis = isRecord(doc.api) ? doc.api : {};
  for (const [name, table] of Object.entries(fromApis)) {
    const target = toApis[name];
    if (!isRecord(table) || !isRecord(table.capabilities) || !isRecord(target)) continue;
    const caps = (isRecord(target.capabilities) ? target.capabilities : (target.capabilities = {})) as Doc;
    for (const [key, value] of Object.entries(table.capabilities)) {
      if (key === "tools" && isRecord(value)) {
        const own = (isRecord(caps.tools) ? caps.tools : (caps.tools = {})) as Doc;
        for (const [toolKey, toolValue] of Object.entries(value)) {
          if (own[toolKey] === undefined) {
            own[toolKey] = structuredClone(toolValue);
            carried = true;
          }
        }
      } else if (caps[key] === undefined) {
        caps[key] = structuredClone(value);
        carried = true;
      }
    }
  }
  if (!carried) return { doc, header };
  const lines = currentHeader.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!FLAG_PATTERN.test(lines[i]!) || header.includes(lines[i]!)) continue;
    kept.push(lines[i]!);
    while (lines[i + 1]?.startsWith("#  ")) kept.push(lines[++i]!);
  }
  if (kept.length === 0) return { doc, header };
  const base = header === "" || header.endsWith("\n") ? header : `${header}\n`;
  return { doc, header: `${base}${kept.join("\n")}\n` };
}

/** A new file's content with its predecessor's capabilities, and a header line naming the source. */
export function withPredecessorCapabilities(
  content: string,
  existing: Iterable<[string, Doc]>,
  labs: Record<string, Lab>,
  defaultProtocol?: string,
  unsupported?: string[],
): string {
  const lines = content.split("\n");
  let i = 0;
  while (i < lines.length && lines[i]!.startsWith("#")) i++;
  const header = lines.slice(0, i);
  const doc = Bun.TOML.parse(lines.slice(i).join("\n")) as Doc;
  const predecessor = findPredecessor(doc, existing, labs, defaultProtocol);
  if (predecessor === undefined) return content;
  const reasoning = isRecord(doc.capabilities) && isRecord(doc.capabilities.reasoning) ? doc.capabilities.reasoning.supported : undefined;
  const lab = typeof doc.base_model === "string" ? labs[doc.base_model] : undefined;
  const added = inheritCapabilities(doc, predecessor.doc, defaultProtocol, (reasoning ?? lab?.reasoning) === true, unsupported);
  if (added.length === 0) return content;
  const source = predecessor.path.replace(/\.toml$/, "");
  header.push(`${INHERITED_NOTE} (${added.join(", ")}) come from ${source}, this host's previous model in the family.`);
  return `${header.join("\n")}\n${formatModelV2(doc)}`;
}
