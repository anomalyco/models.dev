import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { generate } from "../src/generate.js";
import { MissingReasoningOptionsError } from "../src/sync/missing-reasoning-options.js";
import { syncProvider, syncProviderMatrix } from "../src/sync/index.js";
import {
  AtlaraResponse,
  atlaraCloud,
  autoLimit,
  fetchAtlaraModels,
  reasoningOptions,
  type AtlaraModel,
} from "../src/sync/providers/atlara-cloud.js";

const REPO = path.join(import.meta.dirname, "../../..");

function model(overrides: Partial<AtlaraModel> = {}): AtlaraModel {
  return {
    model_id: "sonnet-5.5",
    capabilities: ["chat", "tool_use", "vision", "reasoning", "code"],
    context_window: 1_000_000,
    deprecated: false,
    price_in_hosted: 2,
    price_out_hosted: 10,
    supported_reasoning_efforts: ["low", "medium", "high", "xhigh", "max"],
    task_fit: { coding: 0.9 },
    ...overrides,
  };
}

// The models the fixture lists, each mapped to a lab model in the module's table.
const LISTED = [
  model(),
  model({ model_id: "GLM-5.3", price_in_hosted: 0.63, price_out_hosted: 2.625, supported_reasoning_efforts: ["low", "high", "max"] }),
  model({ model_id: "grok-4.6", context_window: 500_000, supported_reasoning_efforts: ["low", "medium", "high", "xhigh"] }),
  // Atlara's catalogue states 2M; the lab documents 1,048,576.
  model({ model_id: "gemini-3.1-pro-preview", context_window: 2_000_000, supported_reasoning_efforts: ["low", "medium", "high"] }),
  // Reasoning without listed levels: Atlara drops reasoning_effort, so no caller control.
  model({ model_id: "muse-glimmer", context_window: 131_072, supported_reasoning_efforts: undefined }),
  model({ model_id: "DeepSeek-V4.1-Flash", price_in_hosted: 0.1575, price_out_hosted: 0.4725, supported_reasoning_efforts: ["none", "low", "high", "max"] }),
];

// Rows the sync leaves out: local models without a hosted price, deprecated or weak at coding.
function unlisted(count: number): AtlaraModel[] {
  return Array.from({ length: count }, (_, index) =>
    model({ model_id: `local-${index}`, price_in_hosted: 0, price_out_hosted: 0, task_fit: { coding: 0.3 } }));
}

function catalogue(models: AtlaraModel[] = LISTED) {
  return { object: "list", data: [...models, ...unlisted(Math.max(0, 20 - models.length))] };
}

const LAB_FILES = [
  "anthropic/claude-sonnet-5-5",
  "zhipuai/glm-5.3",
  "xai/grok-4.6",
  "google/gemini-3.1-pro-preview",
  "meta/muse-glimmer-30b",
  "deepseek/deepseek-v4.1-flash",
];

test("Atlara Cloud is registered for scheduled sync and fetches its public catalogue without credentials", async () => {
  expect(syncProviderMatrix().include.some((entry) => entry.provider === atlaraCloud.id)).toBe(true);
  let request: Request | undefined;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    return Response.json(catalogue());
  }) as unknown as typeof fetch;
  await fetchAtlaraModels(fetcher);
  expect(request!.url).toBe("https://api.atlara.ai/v1/model-catalogue");
  expect(request!.headers.get("authorization")).toBeNull();

  const unavailable = (async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch;
  expect(fetchAtlaraModels(unavailable)).rejects.toThrow("503");
});

test("empty, truncated and duplicate catalogues fail before any write", () => {
  expect(() => AtlaraResponse.parse({ object: "list", data: [] })).toThrow("empty catalogue");
  expect(() => AtlaraResponse.parse({ object: "list", data: LISTED })).toThrow("truncated catalogue");
  expect(() => AtlaraResponse.parse(catalogue([...LISTED, model()]))).toThrow("duplicate model IDs");
  // Enough rows, but almost none a coding agent can use: also treated as truncated.
  expect(() => atlaraCloud.parseModels(catalogue(LISTED.slice(0, 2)))).toThrow("lists only 2 coding models");
});

test("only current, priced, tool-capable coding models are listed, after auto", () => {
  const rows = atlaraCloud.parseModels(catalogue([
    ...LISTED,
    model({ model_id: "retired", deprecated: true }),
    model({ model_id: "no-tools", capabilities: ["chat", "code"] }),
    model({ model_id: "weak", task_fit: { coding: 0.5 } }),
  ]));
  expect(rows.map((row) => row.model_id)).toEqual(["auto", ...LISTED.map((row) => row.model_id)]);
});

test("reasoning efforts follow the catalogue, and unknown levels are reported instead of dropped", () => {
  expect(reasoningOptions(model({ supported_reasoning_efforts: ["max", "low", "high"] })))
    .toEqual([{ type: "effort", values: ["low", "high", "max"] }]);
  expect(reasoningOptions(model({ supported_reasoning_efforts: [] }))).toEqual([]);
  expect(reasoningOptions(model({ supported_reasoning_efforts: undefined, capabilities: ["chat", "tool_use"] }))).toBeUndefined();
  // Levels decide on their own, without the coarse "reasoning" tag.
  expect(reasoningOptions(model({ capabilities: ["chat", "tool_use"], supported_reasoning_efforts: ["low"] })))
    .toEqual([{ type: "effort", values: ["low"] }]);
  for (const efforts of [["low", "default"], ["hihg"]]) {
    expect(() => reasoningOptions(model({ supported_reasoning_efforts: efforts }))).toThrow(MissingReasoningOptionsError);
  }
});

test("auto has no reasoning control and its limits hold for the listed models", () => {
  // Largest served context (the 2M Gemini row is capped at its lab's 1,048,576); smallest output
  // (Gemini 3.1 Pro's 65,536 against Muse Glimmer's 131,072 and the rest).
  expect(autoLimit(LISTED)).toEqual({ context: 1_048_576, output: 65_536 });
  const auto = atlaraCloud.translateModel(atlaraCloud.parseModels(catalogue())[0]!, {
    existing: () => undefined,
    authored: () => undefined,
  }) as { v2: any; header: string };
  expect(auto.v2.capabilities.reasoning).toEqual({ supported: false });
  expect(auto.v2.limit).toEqual({ context: 1_048_576, output: 65_536 });
  expect(auto.header).toContain("ignored or clamped");
});

test("sync generates the provider cleanly, is idempotent, caps context at the lab's and fails closed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-atlara-cloud-sync-"));
  const modelsDir = path.join(root, "providers/atlara-cloud/models");
  await mkdir(modelsDir, { recursive: true });
  for (const id of LAB_FILES) {
    await mkdir(path.join(root, "models", path.dirname(id)), { recursive: true });
    await copyFile(path.join(REPO, "models", `${id}.toml`), path.join(root, "models", `${id}.toml`));
  }
  for (const file of ["provider.toml", "logo.svg"]) {
    await copyFile(path.join(REPO, "providers/atlara-cloud", file), path.join(root, "providers/atlara-cloud", file));
  }
  let data = catalogue();
  const provider = { ...atlaraCloud, modelsDir, fetchModels: async () => data };
  const file = (id: string) => Bun.file(path.join(modelsDir, `${id}.toml`));
  try {
    const first = await syncProvider(provider, { openIssues: false });
    expect(first).toMatchObject({ created: LISTED.length + 1, updated: 0, deleted: 0, notices: [] });

    const sonnet = Bun.TOML.parse(await file("sonnet-5.5").text()) as Record<string, any>;
    expect(sonnet.base_model).toBe("anthropic/claude-sonnet-5-5");
    expect(sonnet.release_date).toBeUndefined();
    expect(sonnet.limit).toBeUndefined();
    expect(sonnet.capabilities.reasoning).toEqual({ supported: true, effort: ["low", "medium", "high", "xhigh", "max"] });
    expect(sonnet.cost).toEqual({ text: { input: { price: 2 }, output: { price: 10 } } });
    expect(await file("sonnet-5.5").text()).toStartWith("# Synced from Atlara's public catalogue");

    // The lab-context cap: Atlara's 2M becomes the lab's window, which is inherited, not restated.
    const gemini = Bun.TOML.parse(await file("gemini-3.1-pro-preview").text()) as Record<string, any>;
    expect(gemini.limit).toBeUndefined();
    const generated = (await generate(path.join(root, "providers")))["atlara-cloud"]!.models;
    expect(generated["gemini-3.1-pro-preview"]!.limit.context).toBe(1_048_576);
    expect(generated["muse-glimmer"]!.reasoning_options).toEqual([]);
    expect(generated.auto!.reasoning).toBe(false);
    expect(generated.auto!.limit).toEqual({ context: 1_048_576, output: 65_536 });

    // A smaller served context is written, and the lab's larger output is capped to it.
    data = catalogue(LISTED.map((row) => row.model_id === "muse-glimmer" ? { ...row, context_window: 32_000 } : row));
    expect((await syncProvider(provider, { openIssues: false })).updated).toBe(2); // muse-glimmer and auto
    const glimmer = Bun.TOML.parse(await file("muse-glimmer").text()) as Record<string, any>;
    expect(glimmer.limit).toEqual({ context: 32_000, output: 32_000 });

    expect(await syncProvider(provider, { openIssues: false })).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: LISTED.length + 1 });

    // Empty, truncated or duplicate catalogues fail before touching any file.
    const before = await file("sonnet-5.5").text();
    for (const broken of [{ object: "list", data: [] }, { object: "list", data: LISTED }, catalogue([...LISTED, model()])]) {
      data = broken as typeof data;
      expect(syncProvider(provider, { openIssues: false })).rejects.toThrow();
      expect(await file("sonnet-5.5").exists()).toBe(true);
    }
    expect(await file("sonnet-5.5").text()).toBe(before);

    // An unknown effort keeps the model's file and reports it; nothing else is lost.
    data = catalogue([model({ supported_reasoning_efforts: ["low", "turbo"] }), ...LISTED.slice(1)]);
    const unknown = await syncProvider(provider, { openIssues: false });
    expect(unknown.deleted).toBe(0);
    expect(unknown.notices.some((notice) => notice.includes("turbo"))).toBe(true);
    expect(await file("sonnet-5.5").text()).toBe(before);

    // A model the catalogue retires is removed.
    data = catalogue([model({ deprecated: true }), ...LISTED.slice(1)]);
    expect((await syncProvider(provider, { openIssues: false })).deleted).toBe(1);
    expect(await file("sonnet-5.5").exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
