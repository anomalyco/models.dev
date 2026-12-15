import { expect, test } from "bun:test";

import { findPredecessor, inheritCapabilities, keepAuthoredFlags, keepInheritedNote, withPredecessorCapabilities } from "../src/sync/inherit.js";

const labs = {
  "openai/gpt-6.1-sol": { family: "gpt", release_date: "2026-10-01" },
  "openai/gpt-6.1-sol-fast": { family: "gpt", release_date: "2026-10-01" },
  "openai/gpt-6": { family: "gpt", release_date: "2026-08-01" },
  "openai/gpt-6.2-sol": { family: "gpt", release_date: "2026-11-17" },
  "google/gemini-4": { family: "gemini", release_date: "2026-10-15" },
};
const api = { "chat-completions": {}, responses: {} };
const previous = {
  base_model: "openai/gpt-6.1-sol",
  capabilities: { reasoning: { supported: true, effort: ["low"] }, system_updates: true, tools: { supported: true, updates: ["add"] } },
  api: { "chat-completions": {}, responses: { capabilities: { tools: { freeform: ["text"], async: true } } } },
};
const existing: [string, Record<string, unknown>][] = [
  ["openai/gpt-6.toml", { base_model: "openai/gpt-6", api }],
  ["openai/gpt-6.1-sol-fast.toml", { base_model: "openai/gpt-6.1-sol-fast", api }],
  ["openai/gpt-6.1-sol.toml", previous],
  ["google/gemini-4.toml", { base_model: "google/gemini-4", api }],
];

test("the predecessor is the latest earlier model in the family with the same APIs, base before variant", () => {
  const doc = { base_model: "openai/gpt-6.2-sol", api: structuredClone(api) };
  expect(findPredecessor(doc, existing, labs)?.path).toBe("openai/gpt-6.1-sol.toml");
});

test("with other API tables, only the mid-conversation flags of the tables both files list are copied", () => {
  // The new file lists Responses and Messages; the predecessor lists Chat Completions and Responses.
  const doc = { base_model: "openai/gpt-6.2-sol", api: { responses: {}, messages: {} } } as Record<string, any>;
  expect(findPredecessor(doc, existing, labs)?.path).toBe("openai/gpt-6.1-sol.toml");
  const predecessor = {
    ...structuredClone(previous),
    capabilities: { ...structuredClone(previous.capabilities), structured_output: true, effort_updates: true },
    api: { "chat-completions": { capabilities: { effort_updates: false } }, responses: { capabilities: { tools: { updates: ["add", "remove"], async: true } } } },
  };
  // The predecessor's top-level flags hold on each of its APIs, so they land on the shared table; a table's own value wins.
  expect(inheritCapabilities(doc, predecessor)).toEqual([
    "api.responses.capabilities.system_updates", "api.responses.capabilities.effort_updates", "api.responses.capabilities.tools.updates",
  ]);
  expect(doc.api).toEqual({
    responses: { capabilities: { system_updates: true, effort_updates: true, tools: { updates: ["add", "remove"] } } },
    messages: {},
  });
  // Other capabilities hold for the predecessor's API list as a whole, so they aren't copied.
  expect(doc.capabilities).toBeUndefined();
});

test("a predecessor with the same API tables wins over a later one with other tables", () => {
  const labs = {
    "openai/gpt-6": { family: "gpt", release_date: "2026-08-01" },
    "openai/gpt-6.1": { family: "gpt", release_date: "2026-10-01" },
    "openai/gpt-6.2": { family: "gpt", release_date: "2026-11-17" },
  };
  const existing: [string, Record<string, unknown>][] = [
    ["openai/gpt-6.toml", { base_model: "openai/gpt-6", api: { responses: {} } }],
    ["openai/gpt-6.1.toml", { base_model: "openai/gpt-6.1", api: { responses: {}, messages: {} } }],
  ];
  expect(findPredecessor({ base_model: "openai/gpt-6.2", api: { responses: {} } }, existing, labs)?.path).toBe("openai/gpt-6.toml");
  expect(findPredecessor({ base_model: "openai/gpt-6.2", api: { messages: {} } }, existing, labs)?.path).toBe("openai/gpt-6.1.toml");
});

test("a new file without API tables takes shared flags at the top level, and a stated-unsupported flag is skipped", () => {
  const doc = { base_model: "openai/gpt-6.2-sol" } as Record<string, any>;
  const added = inheritCapabilities(doc, previous, "responses", false, ["capabilities.system_updates"]);
  expect(added).toEqual(["capabilities.tools.updates"]);
  expect(doc).toEqual({ base_model: "openai/gpt-6.2-sol", capabilities: { tools: { supported: true, updates: ["add"] } } });
});

test("a new file whose tools are stated unsupported takes no tool details from its predecessor", () => {
  // Other API tables: the shared flags are copied, but not tools.updates.
  const shared = { base_model: "openai/gpt-6.2-sol", capabilities: { tools: { supported: false } } } as Record<string, any>;
  expect(inheritCapabilities(shared, previous, "responses")).toEqual(["capabilities.system_updates"]);
  expect(shared.capabilities.tools).toEqual({ supported: false });
  // Same API tables: neither top-level nor API-table tool details are copied; other capabilities still are.
  const same = { base_model: "openai/gpt-6.2-sol", capabilities: { tools: { supported: false } }, api: structuredClone(api) } as Record<string, any>;
  expect(inheritCapabilities(same, previous)).toEqual(["capabilities.system_updates"]);
  expect(same.capabilities.tools).toEqual({ supported: false });
  expect(same.api.responses.capabilities).toBeUndefined();
});

test("a full file of a lab model, without a base_model, is a predecessor candidate", () => {
  const labs = {
    "anthropic/claude-opus-5": { family: "claude-opus", release_date: "2026-11-24" },
    "anthropic/claude-opus-4-8": { family: "claude-opus", release_date: "2026-08-05" },
    "anthropic/claude-sonnet-5": { family: "claude-sonnet", release_date: "2026-10-01" },
    "anthropic/claude-opus-6": { family: "claude-opus", release_date: "2027-01-01" },
  };
  const inline = {
    name: "Claude Opus 4.8",
    family: "claude-opus",
    release_date: "2026-08-05",
    capabilities: { system_updates: true, effort_updates: true, tools: { supported: true, updates: ["add", "remove", "replace"] } },
  };
  const existing: [string, Record<string, unknown>][] = [
    ["claude-opus-4-8.toml", inline],
    // A full file of another family, or of a later release, is not.
    ["claude-sonnet-5.toml", { family: "claude-sonnet", release_date: "2026-10-01", capabilities: { system_updates: true } }],
    ["claude-opus-6.toml", { family: "claude-opus", release_date: "2027-01-01", capabilities: { system_updates: true } }],
    // Nor is a host's own alias with no lab model of its ID, whatever family and date it states.
    ["claude-opus-latest.toml", { family: "claude-opus", release_date: "2026-11-01", capabilities: { effort_updates: false } }],
  ];
  const content = 'schema = 2\nbase_model = "anthropic/claude-opus-5"\n';
  const out = withPredecessorCapabilities(content, existing, labs, "messages");
  expect(out).toContain("come from claude-opus-4-8, this host's previous model in the family.");
  expect(out).toContain("system_updates = true");
  expect(out).toContain("effort_updates = true");
  expect(out).toContain('updates = ["add", "remove", "replace"]');
});

test("a predecessor has the new model's type", () => {
  const labs = {
    "openai/gpt-4o-transcribe": { family: "gpt", release_date: "2025-03-20", type: "transcription" },
    "openai/gpt-4o": { family: "gpt", release_date: "2024-05-13" },
    "openai/gpt-4.1": { family: "gpt", release_date: "2025-04-14" },
  };
  const existing: [string, Record<string, unknown>][] = [
    ["gpt-4o-transcribe.toml", { base_model: "openai/gpt-4o-transcribe" }],
    ["gpt-4o.toml", { base_model: "openai/gpt-4o", capabilities: { system_updates: true } }],
  ];
  expect(findPredecessor({ base_model: "openai/gpt-4.1" }, existing, labs)?.path).toBe("gpt-4o.toml");
});

test("the family bounds the predecessor: OpenRouter's gpt-5.6-cyber takes gpt-5.5's flags, not gpt-5.6-sol's", () => {
  // gpt-5.6-cyber is in the gpt family; gpt-5.6-sol is in gpt-sol, so its Responses tool changes aren't copied.
  const labs = {
    "openai/gpt-5.5": { family: "gpt", release_date: "2026-04-23" },
    "openai/gpt-5.6-sol": { family: "gpt-sol", release_date: "2026-07-09" },
    "openai/gpt-5.6-cyber": { family: "gpt", release_date: "2026-08-07" },
  };
  const apis = { "chat-completions": {}, responses: {}, messages: {} };
  const existing: [string, Record<string, unknown>][] = [
    ["openai/gpt-5.5.toml", { base_model: "openai/gpt-5.5", capabilities: { system_updates: true }, api: structuredClone(apis) }],
    ["openai/gpt-5.6-sol.toml", {
      base_model: "openai/gpt-5.6-sol",
      capabilities: { system_updates: true },
      api: { ...structuredClone(apis), responses: { capabilities: { tools: { updates: ["add", "remove"] } } } },
    }],
  ];
  const content = 'schema = 2\nbase_model = "openai/gpt-5.6-cyber"\n\n[api.chat-completions]\n\n[api.responses]\n\n[api.messages]\n';
  const out = withPredecessorCapabilities(content, existing, labs);
  expect(out).toContain("(capabilities.system_updates) come from openai/gpt-5.5");
  expect(out).not.toContain("updates = [");
});

test("a rebuilt file keeps the existing file's flags, API-table capabilities and the header lines that source them", () => {
  const current = {
    base_model: "openai/gpt-6.1-sol",
    capabilities: { system_updates: true, effort_updates: true, tools: { supported: true, updates: ["add", "remove"] } },
    api: { messages: { capabilities: { tools: { async: true } } }, gone: { capabilities: { system_updates: true } } },
  };
  const header = "# Toggle: thinking.type = enabled|disabled";
  const currentHeader = "# Old line\n# Mid-conversation: system_updates = true: docs\n#   https://example.com/docs\n# effort_updates = true (live)\n";
  const rebuilt = { base_model: "openai/gpt-6.1-sol", capabilities: { tools: { supported: true, freeform: ["text"] } }, api: { messages: { sdk: {} } } };
  const { doc, header: next } = keepAuthoredFlags(rebuilt, current, header, currentHeader);
  expect(doc.capabilities).toEqual({ tools: { supported: true, freeform: ["text"], updates: ["add", "remove"] }, system_updates: true, effort_updates: true });
  expect(doc.api).toEqual({ messages: { sdk: {}, capabilities: { tools: { async: true } } } });
  expect(next).toBe(`${header}\n# Mid-conversation: system_updates = true: docs\n#   https://example.com/docs\n# effort_updates = true (live)\n`);
  // Values the rebuilt file states win, and tools it says are unsupported take no tool changes.
  const stated = keepAuthoredFlags({ capabilities: { system_updates: false, tools: { supported: false } } }, current).doc;
  expect(stated.capabilities).toEqual({ system_updates: false, tools: { supported: false }, effort_updates: true });
  // Nothing carried leaves the header alone.
  expect(keepAuthoredFlags({}, { capabilities: {} }, header, currentHeader).header).toBe(header);
});

test("only missing hand-set capabilities are copied, never reasoning controls", () => {
  const doc = {
    base_model: "openai/gpt-6.2-sol",
    capabilities: { reasoning: { supported: true, effort: ["low", "max"] }, tools: { supported: true } },
    api: structuredClone(api),
  } as Record<string, any>;
  expect(inheritCapabilities(doc, previous)).toEqual([
    "capabilities.system_updates", "capabilities.tools.updates", "api.responses.capabilities.tools.freeform",
    "api.responses.capabilities.tools.async",
  ]);
  expect(doc.capabilities.reasoning.effort).toEqual(["low", "max"]);
  expect(doc.api.responses.capabilities.tools.freeform).toEqual(["text"]);
  expect(doc.api.responses.capabilities.tools.async).toBe(true);
});

test("capabilities the catalog states unsupported are not copied", () => {
  const doc = { base_model: "openai/gpt-6.2-sol", api: structuredClone(api) } as Record<string, any>;
  expect(inheritCapabilities(doc, previous, undefined, false, ["capabilities.system_updates"])).toEqual([
    "capabilities.tools.updates", "api.responses.capabilities.tools.freeform", "api.responses.capabilities.tools.async",
  ]);
  expect(doc.capabilities.system_updates).toBeUndefined();
});

test("a new file doesn't inherit capabilities the catalog states unsupported", () => {
  const content = 'schema = 2\nbase_model = "openai/gpt-6.2-sol"\n\n[api.chat-completions]\n\n[api.responses]\n';
  const out = withPredecessorCapabilities(content, existing, labs, undefined, ["capabilities.system_updates"]);
  expect(out).not.toContain("system_updates");
  expect(out).toContain("(capabilities.tools.updates, api.responses.capabilities.tools.freeform, api.responses.capabilities.tools.async) come from openai/gpt-6.1-sol");
});

test("a new file gets a header line naming where its capabilities came from", () => {
  const content = '# Synced\nschema = 2\nbase_model = "openai/gpt-6.2-sol"\n\n[api.chat-completions]\n\n[api.responses]\n';
  const out = withPredecessorCapabilities(content, existing, labs);
  expect(out).toContain("come from openai/gpt-6.1-sol, this host's previous model in the family.");
  expect(out).toContain("system_updates = true");
});

test("a rewritten header keeps the note naming the predecessor", () => {
  const note = "# Capabilities the catalog doesn't state (capabilities.system_updates) come from openai/gpt-4.1, this host's previous model in the family.";
  const existing = `# Route: native\n${note}\n`;
  expect(keepInheritedNote(existing, "# Route: native\n")).toBe(existing);
  expect(keepInheritedNote(existing, existing)).toBe(existing);
  expect(keepInheritedNote("# Route: native\n", "# Route: native\n")).toBe("# Route: native\n");
  expect(keepInheritedNote(undefined, "")).toBe("");
});

test("copied tool details bring the predecessor's supported flag into a new tools table", () => {
  const doc: Record<string, unknown> = { base_model: "openai/gpt-6.2-sol", capabilities: { structured_output: true } };
  const added = inheritCapabilities(doc, {
    base_model: "openai/gpt-6.1-sol",
    capabilities: { tools: { supported: true, freeform: ["text", "lark", "regex"] } },
  });
  expect(added).toEqual(["capabilities.tools.freeform"]);
  expect((doc.capabilities as { tools: unknown }).tools).toEqual({ freeform: ["text", "lark", "regex"], supported: true });
});

test("a file without API tables matches a predecessor whose only table is the provider's default API, and a reasoning model takes its reasoning field", () => {
  const labs = {
    "thinkingmachines/inkling-small": { family: "inkling-small", release_date: "2026-07-30" },
    "thinkingmachines/inkling-2-small": { family: "inkling-small", release_date: "2026-11-05" },
  };
  const predecessor = {
    base_model: "thinkingmachines/inkling-small",
    capabilities: { system_updates: true },
    api: { "chat-completions": { compatibility: { reasoning_field: "reasoning_content", max_tokens_field: "max_tokens" } } },
  };
  const doc: Record<string, any> = { base_model: "thinkingmachines/inkling-2-small" };
  const existing: [string, Record<string, unknown>][] = [["thinkingmachines/inkling-small.toml", predecessor]];
  // Without the provider's default API, the tables differ and the files share none, so nothing is copied.
  expect(inheritCapabilities(structuredClone(doc), predecessor)).toEqual([]);
  expect(findPredecessor(doc, existing, labs, "chat-completions")?.path).toBe("thinkingmachines/inkling-small.toml");
  expect(inheritCapabilities(structuredClone(doc), predecessor, "chat-completions")).toEqual(["capabilities.system_updates"]);
  expect(inheritCapabilities(doc, predecessor, "chat-completions", true)).toEqual([
    "capabilities.system_updates", "api.chat-completions.compatibility.reasoning_field",
  ]);
  expect(doc.api).toEqual({ "chat-completions": { compatibility: { reasoning_field: "reasoning_content" } } });
});

test("batch support comes with the predecessor's batch multiplier, unless the catalog states it unsupported", () => {
  const batch = { when: { batch: { equals: true } }, factor: { text: 0.5 } };
  const flex = { when: { service_tier: { equals: "flex" } }, factor: { text: 0.5 } };
  const batched = { ...previous, capabilities: { ...previous.capabilities, batch: true }, cost: { multipliers: [flex, batch] } };
  const doc = { base_model: "openai/gpt-6.2-sol", api: structuredClone(api), cost: { text: { input: { price: 2 } } } } as Record<string, any>;
  expect(inheritCapabilities(doc, batched)).toContain("capabilities.batch");
  expect(doc.capabilities.batch).toBe(true);
  expect(doc.cost).toEqual({ text: { input: { price: 2 } }, multipliers: [batch] });

  const refused = { base_model: "openai/gpt-6.2-sol", api: structuredClone(api) } as Record<string, any>;
  expect(inheritCapabilities(refused, batched, undefined, false, ["capabilities.batch"])).not.toContain("capabilities.batch");
  expect(refused.capabilities.batch).toBeUndefined();
  expect(refused.cost).toBeUndefined();

  const overridden = { base_model: "openai/gpt-6.2-sol", api: structuredClone(api) } as Record<string, any>;
  const withOverride = { ...batched, cost: { text: { input: { price: 1, cache: { read: 0.1 }, overrides: [{ when: { batch: { equals: true } }, cache: { read: 1 } }] } }, multipliers: [batch] } };
  inheritCapabilities(overridden, withOverride);
  expect(overridden.capabilities.batch).toBeUndefined();

  const unpriced = { base_model: "openai/gpt-6.2-sol", api: structuredClone(api) } as Record<string, any>;
  inheritCapabilities(unpriced, { ...batched, cost: { multipliers: [flex] } });
  expect(unpriced.capabilities.batch).toBeUndefined();
});
