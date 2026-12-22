import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider } from "../src/sync/index.js";
import {
  buildZroModel,
  fetchZroModels,
  zro,
  type ZroModel,
} from "../src/sync/providers/zro.js";

const REPO = path.join(import.meta.dir, "../../..");

function zroModel(overrides: Partial<ZroModel> = {}): ZroModel {
  return {
    id: "deepseek-v4.1-flash",
    displayName: "DeepSeek V4.1 Flash",
    contextWindow: 1_048_576,
    maxOutputTokens: 64_000,
    modalities: {
      input: ["text", "image"],
      output: ["text"],
    },
    reasoning: {
      defaultLevel: "high",
      levels: [
        { id: "none" },
        { id: "low" },
        { id: "high" },
        { id: "max" },
      ],
    },
    ...overrides,
  };
}

test("fetches the public Zro model catalog without authentication", async () => {
  let request: RequestInfo | URL | undefined;
  const payload = { version: 1, default: "deepseek-v4.1-flash", models: [zroModel()] };
  const fetcher = (async (input: RequestInfo | URL) => {
    request = input;
    return Response.json(payload);
  }) as typeof fetch;

  await expect(fetchZroModels(fetcher)).resolves.toEqual(payload);
  expect(String(request)).toBe("https://zro.moonmath.ai/api/cli/models/public");
});

test("rejects an empty Zro catalog so transient failures cannot delete models", () => {
  expect(() => zro.parseModels({ version: 1, models: [] })).toThrow();
});

test("skips the auto router silently and tracks concrete missing models", () => {
  expect(zro.skipCreates).toBe(true);
  expect(zro.trackMissingModels).toBe(true);
  expect(zro.sourceID(zroModel({ id: "auto" }))).toBeUndefined();
  expect(zro.sourceID(zroModel({ id: "abyss1" }))).toBe("abyss1");
  expect(zro.translateModel(zroModel({ id: "auto" }), {
    existing: () => undefined,
    authored: () => undefined,
  })).toBeUndefined();
});

test("updates limits, modalities, and reasoning efforts while preserving pricing", () => {
  const updated = buildZroModel(
    zroModel({
      id: "dolly2-security",
      contextWindow: 2_000_000,
      maxOutputTokens: 128_000,
      modalities: { input: ["text", "image"], output: ["text"] },
      reasoning: {
        defaultLevel: "high",
        levels: [{ id: "max" }, { id: "low" }, { id: "high" }],
      },
    }),
    {
      name: "Dolly 2 Security",
      description: "Uncensored long-context model for security and agent workflows",
      open_weights: false,
      release_date: "2026-10-20",
      attachment: false,
      reasoning: true,
      reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
      temperature: true,
      tool_call: true,
      structured_output: true,
      modalities: { input: ["text"], output: ["text"] },
      limit: { context: 1_048_576, output: 131_000 },
      cost: { input: 2.1, output: 6.3, cache_read: 0.45 },
    },
  );

  expect(updated).toMatchObject({
    attachment: true,
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
    modalities: { input: ["text", "image"], output: ["text"] },
    limit: { context: 2_000_000, output: 128_000 },
    cost: { input: 2.1, output: 6.3, cache_read: 0.45 },
  });
});

test("keeps an always-on reasoning model reasoning when it exposes no effort levels", () => {
  const existing = {
    name: "Always On",
    attachment: false,
    reasoning: true,
    reasoning_options: [],
    modalities: { input: ["text" as const], output: ["text" as const] },
    limit: { context: 1_048_576, output: 64_000 },
    cost: { input: 1, output: 3 },
  };

  for (const reasoning of [undefined, { defaultLevel: "high", levels: [] }]) {
    expect(buildZroModel(zroModel({ id: "always-on", reasoning }), existing)).toMatchObject({
      reasoning: true,
      reasoning_options: [],
    });
  }
});

test("keeps shipped Zro v2 files byte-identical when catalog matches and deletes retired models", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "zro-sync-"));
  const modelsDir = path.join(dir, "providers/zro/models");
  const kept = ["deepseek-v4.1-flash", "glm-5.3", "ergo", "ergo-cyber", "dolly2-security", "abyss1"];
  await mkdir(modelsDir, { recursive: true });
  for (const id of kept) {
    await Bun.write(path.join(modelsDir, `${id}.toml`), Bun.file(path.join(REPO, "providers/zro/models", `${id}.toml`)));
  }
  await Bun.write(path.join(modelsDir, "retired-model.toml"), Bun.file(path.join(REPO, "providers/zro/models/abyss1.toml")));
  for (const lab of ["deepseek/deepseek-v4.1-flash", "zhipuai/glm-5.3", "amazon/ergo-1.0"]) {
    await mkdir(path.dirname(path.join(dir, "models", lab)), { recursive: true });
    await Bun.write(path.join(dir, "models", `${lab}.toml`), Bun.file(path.join(REPO, "models", `${lab}.toml`)));
  }
  const before = await Promise.all(kept.map((id) => Bun.file(path.join(modelsDir, `${id}.toml`)).text()));

  try {
    const result = await syncProvider(
      {
        ...zro,
        modelsDir,
        async fetchModels() {
          return {
            version: 1,
            default: "deepseek-v4.1-flash",
            models: [
              zroModel(),
              zroModel({
                id: "glm-5.3",
                maxOutputTokens: 131_000,
                modalities: { input: ["text"], output: ["text"] },
                reasoning: { defaultLevel: "high", levels: [{ id: "low" }, { id: "high" }, { id: "max" }] },
              }),
              zroModel({
                id: "ergo",
                displayName: "Ergo",
                maxOutputTokens: 128_000,
                modalities: { input: ["text"], output: ["text"] },
                reasoning: { defaultLevel: "high", levels: [{ id: "none" }, { id: "high" }] },
              }),
              zroModel({
                id: "ergo-cyber",
                displayName: "Ergo Cyber",
                maxOutputTokens: 128_000,
                modalities: { input: ["text"], output: ["text"] },
                reasoning: { defaultLevel: "high", levels: [{ id: "none" }, { id: "high" }] },
              }),
              zroModel({
                id: "dolly2-security",
                maxOutputTokens: 131_000,
                modalities: { input: ["text"], output: ["text"] },
                reasoning: { defaultLevel: "high", levels: [{ id: "low" }, { id: "high" }, { id: "max" }] },
              }),
              zroModel({
                id: "abyss1",
                maxOutputTokens: 64_000,
                modalities: { input: ["text"], output: ["text"] },
                reasoning: { defaultLevel: "high", levels: [{ id: "none" }, { id: "low" }, { id: "high" }, { id: "max" }] },
              }),
              zroModel({ id: "auto", modalities: { input: ["text"], output: ["text"] } }),
            ],
          };
        },
      },
      { dir, openIssues: false },
    );

    expect(result.updated).toBe(0);
    expect(result.deleted).toBe(1);
    const after = await Promise.all(kept.map((id) => Bun.file(path.join(modelsDir, `${id}.toml`)).text()));
    expect(after).toEqual(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
