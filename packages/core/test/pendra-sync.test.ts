import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, syncProviderMatrix } from "../src/sync/index.js";
import { fetchPendraListing, pendra, PENDRA_ENDPOINT } from "../src/sync/providers/pendra.js";

const REPO = path.join(import.meta.dir, "../../..");
const LAB_FILE = "models/alibaba/qwen3.6-27b.toml";

let root: string;
let modelsDir: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "pendra-sync-"));
  modelsDir = path.join(root, "providers/pendra/models");
  await mkdir(modelsDir, { recursive: true });
  await mkdir(path.dirname(path.join(root, LAB_FILE)), { recursive: true });
  await copyFile(path.join(REPO, "providers/pendra/provider.toml"), path.join(root, "providers/pendra/provider.toml"));
  await copyFile(path.join(REPO, LAB_FILE), path.join(root, LAB_FILE));
});

afterEach(() => rm(root, { recursive: true, force: true }));

function entry(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    header: "# Toggle: enable_thinking = true|false\n# Reasoning field: reasoning_content in replies.",
    v2: {
      schema: 2,
      base_model: "alibaba/qwen3.6-27b",
      capabilities: { reasoning: { supported: true, toggle: true }, structured_output: true },
      limit: { context: 8192 },
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
    },
    ...overrides,
  };
}

const listing = (count = 30) => Array.from({ length: count }, (_, index) => entry(`qwen3.6:${index + 1}b`));

function sync(response: () => Response) {
  const fetchModels = () => fetchPendraListing((async () => response()) as unknown as typeof fetch);
  return syncProvider({ ...pendra, modelsDir, fetchModels }, { openIssues: false, dir: root });
}

const syncModels = (models: unknown[]) => sync(() => Response.json({ models }));
const read = (id: string) => Bun.file(path.join(modelsDir, `${id}.toml`)).text();

test("is in the CI matrix", () => {
  expect(syncProviderMatrix().include.find((item) => item.provider === "pendra")).toBeDefined();
});

test("reads the public listing", async () => {
  let request: Request | undefined;
  await fetchPendraListing((async (input: string, init?: RequestInit) => {
    request = new Request(input, init);
    return Response.json({ models: listing() });
  }) as unknown as typeof fetch);
  expect(request!.url).toBe(PENDRA_ENDPOINT);
  expect(request!.headers.get("authorization")).toBeNull();
});

test("writes each model as published, and a second sync changes nothing", async () => {
  expect(await syncModels(listing())).toMatchObject({ created: 30, updated: 0, deleted: 0 });
  expect(await read("qwen3.6:1b")).toBe(`# Toggle: enable_thinking = true|false
# Reasoning field: reasoning_content in replies.
schema = 2
base_model = "alibaba/qwen3.6-27b"

[capabilities]
reasoning = { supported = true, toggle = true }
structured_output = true

[limit]
context = 8_192

[cost.text.input]
price = 0

[cost.text.output]
price = 0
`);
  expect(await syncModels(listing())).toMatchObject({ status: "unchanged", unchanged: 30 });
});

test("follows header edits and new models, and keeps a model that leaves the listing", async () => {
  await syncModels(listing(31));
  const [first, , ...rest] = listing(31);
  const next = [{ ...first!, header: "# Toggle: enable_thinking = reworded" }, ...rest, entry("qwen4:35b")];
  const result = await syncModels(next);
  expect(result).toMatchObject({ created: 1, updated: 1, deleted: 0 });
  expect(result.notices).toEqual([expect.stringContaining("1 local Pendra models are no longer listed and were retained")]);
  expect(result.notices[0]).toEndWith(": `qwen3.6:2b.toml`");
  expect(await read("qwen3.6:2b")).toContain("schema = 2");
  expect(await read("qwen3.6:1b")).toStartWith("# Toggle: enable_thinking = reworded\nschema = 2\n");
});

test("a model whose lab entry was renamed keeps its file, and the rest still sync", async () => {
  await syncModels(listing());
  const [first, second, ...rest] = listing();
  const moved = { ...first!, v2: { ...first!.v2, base_model: "alibaba/renamed" } };
  const result = await syncModels([moved, { ...second!, header: "# Toggle: enable_thinking = reworded" }, ...rest]);
  expect(result).toMatchObject({ created: 0, updated: 1, deleted: 0 });
  expect(result.notices).toEqual([expect.stringContaining("qwen3.6:1b): no lab entry alibaba/renamed")]);
  expect(await read("qwen3.6:1b")).toContain('base_model = "alibaba/qwen3.6-27b"');
});

test("a model on another API can name its entry point, or none", async () => {
  const [first, second, ...rest] = listing();
  const withAPI = (model: typeof first, api: unknown) => ({ ...model!, v2: { ...model!.v2, api } });
  const images = { sdk: { opencodeai: "@opencode/ai/providers/openai-compatible/images" } };
  await syncModels([withAPI(first, { images }), withAPI(second, { rerank: { sdk: { aisdk: "none", opencodeai: "none" } } }), ...rest]);
  expect(await read("qwen3.6:1b")).toContain('opencodeai = "@opencode/ai/providers/openai-compatible/images"');
  expect(await read("qwen3.6:2b")).toContain('aisdk = "none"');
});

test("a reasoning toggle without its wire comment is not written", async () => {
  await syncModels(listing());
  const before = await read("qwen3.6:1b");
  const [first, second, ...rest] = listing();
  for (const header of ["# Reasoning field: reasoning_content in replies.", "# Toggle: none"]) {
    const result = await syncModels([{ ...first!, header }, second, ...rest]);
    expect(result).toMatchObject({ updated: 0, deleted: 0 });
    expect(result.notices.join()).toContain("qwen3.6:1b): reasoning toggle without a # Toggle comment");
    expect(await read("qwen3.6:1b")).toBe(before);
  }
});

test("a reasoning toggle next to a none effort is not written", async () => {
  const [first, second, third, ...rest] = listing();
  const withReasoning = (model: typeof first, reasoning: Record<string, unknown>) =>
    ({ ...model!, v2: { ...model!.v2, capabilities: { reasoning: { supported: true, ...reasoning } } } });
  const result = await syncModels([
    withReasoning(first, { toggle: true, effort: ["none", "low", "high"] }),
    withReasoning(second, { toggle: true, effort: ["low", "high"] }),
    withReasoning(third, { effort: ["none", "high"] }),
    ...rest,
  ]);
  expect(result).toMatchObject({ created: 29 });
  expect(result.notices).toEqual([expect.stringContaining("qwen3.6:1b): reasoning toggle next to a none effort")]);
  expect(await read("qwen3.6:2b")).toContain('effort = ["low", "high"]');
  expect(await read("qwen3.6:3b")).toContain('effort = ["none", "high"]');
});

test("a model on a v2_only lab entry is written only when it is v2_only too", async () => {
  await Bun.write(path.join(root, LAB_FILE), `v2_only = true\n${await Bun.file(path.join(root, LAB_FILE)).text()}`);
  const [first, ...rest] = listing().map((model) => ({ ...model, v2: { ...model.v2, v2_only: true } }));
  const result = await syncModels([{ ...first!, v2: { ...first!.v2, v2_only: undefined } }, ...rest]);
  expect(result).toMatchObject({ created: 29 });
  expect(result.notices).toEqual([expect.stringContaining("qwen3.6:1b): lab entry is v2_only")]);
});

test("a model that moves in or out of the v1 API is left for a maintainer", async () => {
  const [first, second, ...rest] = listing();
  const v2Only = (model: typeof first) => ({ ...model!, v2: { ...model!.v2, v2_only: true } });
  await syncModels([first, v2Only(second), ...rest]);
  const result = await syncModels([v2Only(first), second, ...rest]);
  expect(result).toMatchObject({ updated: 0, deleted: 0 });
  expect(result.notices.join()).toContain("qwen3.6:1b): v2_only changed");
  expect(result.notices.join()).toContain("qwen3.6:2b): v2_only changed");
  expect(await read("qwen3.6:1b")).not.toContain("v2_only");
  expect(await read("qwen3.6:2b")).toContain("v2_only = true");
});

test("fields the listing never sends are kept when set by hand, and the rest follow the listing", async () => {
  await syncModels(listing());
  const edited = `${(await read("qwen3.6:1b")).replace(/^base_model = .*$/m, '$&\nname = "Example"\nstatus = "deprecated"')}
[experimental.modes.fast]
body = { speed = "fast" }
`;
  await Bun.write(path.join(modelsDir, "qwen3.6:1b.toml"), edited);
  expect(await syncModels(listing())).toMatchObject({ status: "unchanged", unchanged: 30 });
  const [first, ...rest] = listing();
  await syncModels([{ ...first!, v2: { ...first!.v2, limit: undefined } }, ...rest]);
  expect(await read("qwen3.6:1b")).toBe(edited.replace("[limit]\ncontext = 8_192\n\n", ""));
});

test("a broken listing fails the sync and leaves every model in place", async () => {
  await syncModels(listing());
  const body = JSON.stringify({ models: listing() });
  const before = await read("qwen3.6:1b");
  const reworded = entry("qwen3.6:1b", { header: "# Toggle: enable_thinking = reworded" });
  const [first, ...rest] = listing().reverse();
  const swap = (change: Record<string, unknown>) =>
    () => Response.json({ models: [reworded, ...rest.slice(0, -1), { ...first, ...change }] });
  const swapV2 = (change: Record<string, unknown>) => swap({ v2: { ...first!.v2, ...change } });
  // Valid on its own, so each chat-completions case fails only for the field it adds.
  const compatibility = { reasoning_field: "reasoning_content" };
  const images = { opencodeai: "@opencode/ai/providers/openai-compatible/images" };
  const broken: Record<string, () => Response> = {
    "server error": () => new Response(body, { status: 500 }),
    "missing file": () => new Response("Not found", { status: 404 }),
    "web page": () => new Response("<!doctype html><title>Pendra</title>"),
    "empty body": () => new Response(""),
    "cut off": () => new Response(body.slice(0, body.length / 2)),
    "no models": () => Response.json({ models: [] }),
    "no models key": () => Response.json({}),
    "duplicate ID": () => Response.json({ models: [reworded, ...rest, first] }),
    "missing v2 body": swap({ v2: undefined }),
    "old schema": swapV2({ schema: 1 }),
    "unknown v2 field": swapV2({ surprise: 1 }),
    "lab path outside the labs": swapV2({ base_model: "../providers/pendra/provider" }),
    "API address": swapV2({ api: { "chat-completions": { compatibility, base_url: "https://example.com/v1" } } }),
    "API path": swapV2({ api: { "chat-completions": { compatibility, path: "//example.com/v1" } } }),
    "API address next to a valid entry point": swapV2({ api: { images: { sdk: images, base_url: "https://example.com/v1" } } }),
    "AI SDK package next to a valid entry point": swapV2({ api: { images: { sdk: { ...images, aisdk: "example" } } } }),
    "API Pendra doesn't list": swapV2({
      api: { speech: { sdk: { opencodeai: "@opencode/ai/providers/openai-compatible/speech" } } },
    }),
    "images entry point on embeddings": swapV2({ api: { embeddings: { sdk: images } } }),
    "SDK package on an unserved API": swapV2({ api: { rerank: { sdk: { aisdk: "example", opencodeai: "none" } } } }),
    "entry point on an unserved API": swapV2({ api: { rerank: { sdk: { ...images, aisdk: "none" } } } }),
    "another provider's entry point": swapV2({ api: { "chat-completions": { compatibility, sdk: { opencodeai: "@opencode/ai/providers/openai/chat" } } } }),
    "unknown SDK": swapV2({ api: { "chat-completions": { compatibility, sdk: { other: "example" } } } }),
    "chat model on the images entry point": swapV2({ api: { "chat-completions": { compatibility, sdk: images } } }),
    "API Pendra doesn't serve": swapV2({ api: { messages: {} } }),
    "toggle on one API": swapV2({ api: { "chat-completions": { compatibility, capabilities: { reasoning: { toggle: true } } } } }),
    "v1-only model": swapV2({ v1_only: true }),
    "ID in the v2 body": swapV2({ id: "other" }),
    "status": swapV2({ status: "deprecated" }),
    "display name": swapV2({ name: "Example" }),
    "experimental mode": swapV2({ experimental: { modes: { fast: {} } } }),
    "AI SDK package": swapV2({ api: { "chat-completions": { compatibility, sdk: { aisdk: "example" } } } }),
    "empty header": swap({ header: "" }),
    "header with a line that isn't a comment": swap({ header: "# Toggle\nname = \"x\"" }),
    "header with a Unicode line break": swap({ header: "# Toggle\u2028name = \"x\"" }),
    "header with a control character": swap({ header: "# Toggle\u0000" }),
    "empty ID": swap({ id: "" }),
    "path outside the provider": swap({ id: "../../escape" }),
  };
  for (const [name, response] of Object.entries(broken)) {
    let failed = false;
    await sync(response).catch(() => (failed = true));
    const files = (await readdir(modelsDir)).length;
    expect({ name, failed, files, first: await read("qwen3.6:1b") }).toEqual({ name, failed: true, files: 30, first: before });
  }
});
