import { expect, test } from "bun:test";
import path from "node:path";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

import { generate, generateV2 } from "../src/index.js";
import { limitErrors, providerLimitEntries } from "../src/limits";

async function withFixture<T>(callback: (root: string) => Promise<T>) {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-limits-test-"));
  try {
    return await callback(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function write(root: string, file: string, content: string) {
  const filePath = path.join(root, file);
  await mkdir(path.dirname(filePath), { recursive: true });
  await Bun.write(filePath, content);
}

test("accepts output and input within the context", () => {
  expect(limitErrors([{ file: "a.toml", limit: { context: 128_000, input: 100_000, output: 128_000 } }])).toEqual([]);
});

test("names the file and both numbers when output exceeds the context", () => {
  expect(limitErrors([{ file: "providers/x/models/y.toml", limit: { context: 8_192, output: 16_384 } }])).toEqual([
    "providers/x/models/y.toml: limit.output (16384) is larger than limit.context (8192)",
  ]);
});

test("flags an input larger than the context", () => {
  expect(limitErrors([{ file: "a.toml", limit: { context: 128_000, input: 272_000 } }])).toEqual([
    "a.toml: limit.input (272000) is larger than limit.context (128000)",
  ]);
});

test("skips models that don't output text", () => {
  expect(
    limitErrors([
      { file: "tts.toml", limit: { context: 8_192, output: 16_384 }, modalities: { output: ["audio/wav"] } },
      { file: "embed.toml", limit: { context: 512, output: 1_024 }, modalities: { output: ["embedding"] } },
      { file: "image.toml", limit: { context: 8_192, output: 16_384 }, modalities: { output: ["image/png"] } },
    ]),
  ).toEqual([]);
  expect(
    limitErrors([{ file: "chat.toml", limit: { context: 8_192, output: 16_384 }, modalities: { output: ["text", "image/png"] } }]),
  ).toHaveLength(1);
});

test("skips entries without a positive context or without the other value", () => {
  expect(
    limitErrors([
      { file: "a.toml", limit: { context: 0, output: 10 } },
      { file: "b.toml", limit: { output: 10 } },
      { file: "c.toml", limit: { context: 10 } },
      { file: "d.toml" },
    ]),
  ).toEqual([]);
});

test("checks resolved limits on v1_only models without duplicating v2 models", async () => {
  await withFixture(async (root) => {
    await write(
      root,
      "providers/p/provider.toml",
      'name = "P"\nnpm = "@ai-sdk/openai-compatible"\nenv = ["P_API_KEY"]\ndoc = "https://example.com"\napi = "https://example.com/v1"\n',
    );
    await write(
      root,
      "models/lab/base.toml",
      'schema = 2\nname = "Base"\ndescription = "Base model"\nrelease_date = "2026-01-01"\nopen_weights = false\n\n[modalities]\ninput = ["text"]\noutput = ["text"]\n\n[capabilities]\ntools = { supported = false }\nreasoning = { supported = false }\ntemperature = true\ntop_p = true\ntop_k = false\n\n[limit]\ncontext = 8_192\noutput = 4_096\n',
    );
    await write(
      root,
      "providers/p/models/both.toml",
      'schema = 2\nbase_model = "lab/base"\n\n[limit]\noutput = 16_384\n',
    );
    await write(
      root,
      "providers/p/models/legacy-output.toml",
      'schema = 2\nv1_only = true\nbase_model = "lab/base"\n\n[limit]\noutput = 16_384\n',
    );
    await write(
      root,
      "providers/p/models/legacy-input.toml",
      'schema = 2\nv1_only = true\nbase_model = "lab/base"\n\n[limit]\ninput = 16_384\n',
    );

    const providersDir = path.join(root, "providers");
    const v1 = await generate(providersDir);
    const v2 = await generateV2(providersDir);

    expect(v2.p?.models["legacy-output"]).toBeUndefined();
    expect(v2.p?.models["legacy-input"]).toBeUndefined();
    expect(limitErrors(providerLimitEntries(v1, v2)).sort()).toEqual([
      "providers/p/models/both.toml: limit.output (16384) is larger than limit.context (8192)",
      "providers/p/models/legacy-input.toml: limit.input (16384) is larger than limit.context (8192)",
      "providers/p/models/legacy-output.toml: limit.output (16384) is larger than limit.context (8192)",
    ]);
  });
});

test("exempts v1_only non-text model types from text limit checks", () => {
  expect(
    limitErrors(
      providerLimitEntries(
        {
          p: {
            models: {
              embed: {
                type: "embedding",
                limit: { context: 512, output: 1_024 },
                modalities: { output: ["text"] },
              },
            },
          },
        },
        {},
      ),
    ),
  ).toEqual([]);
});
