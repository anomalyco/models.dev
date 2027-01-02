import { describe, expect, test } from "bun:test";
import path from "node:path";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

import { generate, generateCatalog, generateV2, ModelFamily, ModelFamilyV2 } from "../src/index.js";

async function withFixture<T>(callback: (root: string) => Promise<T>) {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-test-"));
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

function stable(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stable).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

describe("catalog generation", () => {
  test("publishes new families only in v2 without hiding v1 models", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/gateway/provider.toml", providerToml("Gateway"));
      await write(root, "models/lab/model.toml", modelMetadataToml().replace('family = "gpt"', 'family = "k-exaone"'));
      await write(root, "models/lab/legacy.toml", modelMetadataToml());
      const hosted = (base: string, fields = "") => `schema = 2\nbase_model = "${base}"\n${fields}\n[capabilities]\nreasoning = { supported = false }\n`;
      await write(root, "providers/gateway/models/inherit.toml", hosted("lab/model"));
      await write(root, "providers/gateway/models/override.toml", hosted("lab/legacy", 'family = "exaone"\n'));
      await write(root, "providers/gateway/models/omit.toml", hosted("lab/model", 'base_model_omit = ["family"]\n'));
      await write(root, "providers/gateway/models/legacy.toml", hosted("lab/legacy"));

      for (const family of ["exaone", "k-exaone"]) {
        expect(ModelFamily.safeParse(family).success).toBe(false);
        expect(ModelFamilyV2.safeParse(family).success).toBe(true);
      }

      const v1 = await generateCatalog(root);
      expect(v1.models["lab/model"]).toBeDefined();
      expect(v1.models["lab/model"]?.family).toBeUndefined();
      const v1Models = v1.providers.gateway?.models;
      expect(v1Models?.inherit).toBeDefined();
      expect(v1Models?.inherit?.family).toBeUndefined();
      expect(v1Models?.override?.family).toBe("gpt");
      expect(v1Models?.omit?.family).toBeUndefined();
      expect(v1Models?.legacy?.family).toBe("gpt");

      const v2 = await generateV2(path.join(root, "providers"));
      const v2Models = v2.gateway?.models;
      expect(v2Models?.inherit?.family).toBe("k-exaone");
      expect(v2Models?.override?.family).toBe("exaone");
      expect(v2Models?.omit?.family).toBeUndefined();
      expect(v2Models?.legacy?.family).toBe("gpt");
    });
  });

  test("rejects providers with no models", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/empty/provider.toml", providerToml("Empty"));

      expect(generate(path.join(root, "providers"))).rejects.toThrow(
        'Provider "empty" has no models',
      );
    });
  });

  test("leaves a provider whose models are all v2_only out of v1", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/v2/provider.toml", providerToml("V2"));
      await write(root, "models/lab/model.toml", modelMetadataToml());
      await write(root, "providers/v2/models/model.toml", 'schema = 2\nv2_only = true\nbase_model = "lab/model"\n\n[capabilities]\nreasoning = { supported = true }\n');

      const catalog = await generateCatalog(root);
      expect(catalog.providers.v2).toBeUndefined();
      const v2 = await generateV2(path.join(root, "providers"));
      expect(Object.keys(v2.v2?.models ?? {})).toEqual(["model"]);
    });
  });

  test("leaves a v1_only model out of v2 while keeping it in v1", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/p/provider.toml", providerToml("P"));
      await write(root, "models/lab/kept.toml", modelMetadataToml());
      await write(root, "models/lab/legacy.toml", modelMetadataToml());
      await write(root, "providers/p/models/kept.toml", 'schema = 2\nbase_model = "lab/kept"\n\n[capabilities]\nreasoning = { supported = false }\n');
      await write(root, "providers/p/models/legacy.toml", 'schema = 2\nv1_only = true\nbase_model = "lab/legacy"\n\n[capabilities]\nreasoning = { supported = false }\n');

      const catalog = await generateCatalog(root);
      expect(Object.keys(catalog.providers.p?.models ?? {}).sort()).toEqual(["kept", "legacy"]);
      const v2 = await generateV2(path.join(root, "providers"));
      expect(Object.keys(v2.p?.models ?? {})).toEqual(["kept"]);
    });
  });

  test("leaves a v1_only API entry out of v2 while keeping v1 and other v2 APIs", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/amazon-bedrock/provider.toml", 'name = "Amazon Bedrock"\nnpm = "@ai-sdk/amazon-bedrock"\nenv = ["AWS_REGION"]\ndoc = "https://example.com"\n');
      await write(root, "models/lab/model.toml", modelMetadataToml());
      await write(
        root,
        "providers/amazon-bedrock/models/anthropic.test.toml",
        'schema = 2\nbase_model = "lab/model"\n\n[capabilities]\nreasoning = { supported = false }\n\n[api.converse]\nv1_only = true\n\n[api.messages]\nbase_url = "https://bedrock-mantle.us-east-1.api.aws/anthropic/v1"\nsdk = { aisdk = "@ai-sdk/anthropic" }\n',
      );

      const catalog = await generateCatalog(root);
      expect(catalog.providers["amazon-bedrock"]?.models["anthropic.test"]?.provider).toBeUndefined();
      const v2 = await generateV2(path.join(root, "providers"));
      expect(Object.keys(v2["amazon-bedrock"]?.models["anthropic.test"]?.api ?? {})).toEqual(["messages"]);
      expect(v2["amazon-bedrock"]?.models["anthropic.test"]?.recommended_api).toBe("messages");
    });
  });

  test("splits v2 text and image output prices while v1 keeps the text rate", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/v2/provider.toml", providerToml("V2"));
      await write(root, "models/google/model.toml", modelMetadataToml());
      await write(root, "providers/v2/models/model.toml", `schema = 2
base_model = "google/model"
type = "image"
[modalities]
input = ["text"]
output = ["text", "image/png"]

[capabilities]
reasoning = { supported = false }

[cost.text.input]
price = 1.5

[cost.text.output]
price = 7.5

[cost.image.output]
price = 30
`);

      const catalog = await generateCatalog(root);
      expect(catalog.providers.v2?.models.model?.cost).toMatchObject({ input: 1.5, output: 7.5 });
      const v2 = await generateV2(path.join(root, "providers"));
      expect(v2.v2?.models.model?.cost).toEqual({
        text: { input: { price: 1.5 }, output: { price: 7.5 } },
        image: { output: { price: 30 } },
      });
    });
  });

  test("base_model publishes canonical identity with the provider model", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/direct/provider.toml", providerToml("Direct"));
      await write(root, "providers/factored/provider.toml", providerToml("Factored"));
      await write(root, "models/lab/model.toml", modelMetadataToml());
      await write(
        root,
        "providers/direct/models/model.toml",
        `${providerFieldsToml()}
[cost.text.input]
price = 1.25
cache = { read = 0.125 }

[cost.text.output]
price = 2.50
`,
      );
      await write(
        root,
        "providers/factored/models/model.toml",
        `schema = 2
base_model = "lab/model"

[capabilities]
reasoning = { supported = true }
structured_output = true

[cost.text.input]
price = 1.25
cache = { read = 0.125 }

[cost.text.output]
price = 2.50
`,
      );

      const catalog = await generateCatalog(root);

      expect(catalog.models["lab/model"]?.benchmarks).toEqual([
        {
          name: "SWE-Bench Verified",
          score: 71.2,
          metric: "resolved",
          harness: "Example Harness",
          variant: "high",
          dataset: "verified",
          version: "1",
          source: "https://example.com/benchmarks",
        },
      ]);
      expect(catalog.models["lab/model"]?.weights).toEqual([
        {
          label: "Weights",
          url: "https://huggingface.co/lab/model",
          format: "safetensors",
        },
      ]);

      expect(catalog.providers.factored?.models.model).toEqual({
        ...catalog.providers.direct?.models.model,
        canonical_model_id: "lab/model",
      });
      expect(catalog.providers.factored?.models.model).not.toHaveProperty(
        "base_model",
      );
      expect(catalog.providers.factored?.models.model).not.toHaveProperty(
        "benchmarks",
      );
    });
  });

  test("base_model_omit removes inherited metadata fields", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/provider/provider.toml", providerToml("Provider"));
      await write(root, "models/lab/model.toml", modelMetadataToml());
      await write(
        root,
        "providers/provider/models/model.toml",
        `schema = 2
base_model = "lab/model"
base_model_omit = ["limit.input", "knowledge"]

[capabilities]
reasoning = { supported = true }

[cost.text.input]
price = 1.25

[cost.text.output]
price = 2.50

[limit]
context = 200_000
output = 32_000
`,
      );

      const providers = await generate(path.join(root, "providers"));
      const model = providers.provider?.models.model;

      expect(model?.knowledge).toBeUndefined();
      expect(model?.limit).toEqual({
        context: 200_000,
        output: 32_000,
      });
    });
  });

  test("v2 preserves nested limits, overrides, and omissions without changing v1", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/provider/provider.toml", providerToml("Provider"));
      await write(
        root,
        "models/lab/model.toml",
        modelMetadataToml().replace("reasoning = { supported = true }", "reasoning = { supported = false }") + `
[limit.image]
max_per_request = 8
max_bytes = 1024

[limit.pdf]
max_per_request = 3
max_pages = 99
`,
      );
      await write(
        root,
        "providers/provider/models/model.toml",
        `schema = 2
base_model = "lab/model"
base_model_omit = ["limit.pdf.max_pages"]

[limit]
request_bytes = 4096

[limit.image]
max_per_request = 4
`,
      );

      const providersDir = path.join(root, "providers");
      const v2 = await generateV2(providersDir);
      expect(v2.provider?.models.model?.limit).toMatchObject({
        request_bytes: 4096,
        image: { max_per_request: 4, max_bytes: 1024 },
      });
      expect(v2.provider?.models.model?.limit?.pdf).toEqual({ max_per_request: 3 });

      const v1 = await generate(providersDir);
      const limit = v1.provider?.models.model?.limit;
      for (const field of ["image", "pdf", "request_bytes"]) {
        expect(limit).not.toHaveProperty(field);
      }
    });
  });

  test("base_model can inherit sibling fields from partial object overrides", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/provider/provider.toml", providerToml("Provider"));
      await write(root, "models/lab/model.toml", modelMetadataToml());
      await write(
        root,
        "providers/provider/models/model.toml",
        `schema = 2
base_model = "lab/model"
open_weights = true

[capabilities]
reasoning = { supported = true }

[cost.text.input]
price = 1.25

[cost.text.output]
price = 2.50

[limit]
context = 200_000
`,
      );

      const providers = await generate(path.join(root, "providers"));
      const model = providers.provider?.models.model;

      expect(model?.open_weights).toBe(true);
      expect(model?.limit).toEqual({
        context: 200_000,
        input: 272_000,
        output: 128_000,
      });
    });
  });

  test("v1_alias providers serve the target's models with renamed env vars", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/target/provider.toml", providerToml("Target"));
      await write(
        root,
        "providers/target/models/model.toml",
        `${providerFieldsToml()}
[api.responses]
base_url = "https://\${TARGET_RESOURCE}.example.com/v1"

[cost.text.input]
price = 1

[cost.text.output]
price = 2
`,
      );
      await write(
        root,
        "providers/legacy/provider.toml",
        `${providerToml("Legacy")}
[v1_alias]
provider = "target"
env = { TARGET_RESOURCE = "LEGACY_RESOURCE" }
`,
      );

      const providers = await generate(path.join(root, "providers"));
      expect(Object.keys(providers.legacy!)).not.toContain("v1_alias");
      expect(providers.legacy?.name).toBe("Legacy");
      expect(providers.legacy?.models.model?.provider?.api).toBe(
        "https://${LEGACY_RESOURCE}.example.com/v1",
      );
      expect(providers.target?.models.model?.provider?.api).toBe(
        "https://${TARGET_RESOURCE}.example.com/v1",
      );
    });
  });

  test("v1_alias renames the target's provider-level api and rejects model files", async () => {
    await withFixture(async (root) => {
      await write(
        root,
        "providers/target/provider.toml",
        `name = "Target"
npm = "@ai-sdk/openai"
env = ["TARGET_RESOURCE", "TARGET_KEY"]
api = "https://\${TARGET_RESOURCE}.example.com/v1"
doc = "https://example.com/models"
`,
      );
      await write(root, "providers/target/models/plain.toml", `${providerFieldsToml()}
[cost.text.input]
price = 1

[cost.text.output]
price = 2
`);
      const alias = `name = "Legacy"
npm = "@ai-sdk/openai"
env = ["LEGACY_RESOURCE", "LEGACY_KEY"]
doc = "https://example.com/models"

[v1_alias]
provider = "target"
env = { TARGET_RESOURCE = "LEGACY_RESOURCE", TARGET_KEY = "LEGACY_KEY" }
`;
      await write(root, "providers/legacy/provider.toml", alias);

      const providers = await generate(path.join(root, "providers"));
      expect(providers.legacy?.api).toBe("https://${LEGACY_RESOURCE}.example.com/v1");
      expect(providers.legacy?.models.plain?.provider).toBeUndefined();
      expect(JSON.stringify(providers.legacy)).not.toContain("TARGET_");

      await write(root, "providers/legacy/models/plain.toml", `${providerFieldsToml()}`);
      expect(generate(path.join(root, "providers"))).rejects.toThrow("can't have a models directory");
    });
  });

  test("repository provider TOMLs do not use legacy extends tables", async () => {
    const root = path.join(import.meta.dirname, "..", "..", "..");
    const matches: string[] = [];

    for await (const file of new Bun.Glob("providers/**/*.toml").scan({
      cwd: root,
    })) {
      const text = await Bun.file(path.join(root, file)).text();
      if (/^\[extends\]/m.test(text)) matches.push(file);
    }

    expect(matches).toEqual([]);
  });

  test("repository provider JSON strips authored metadata pointers", async () => {
    const root = path.join(import.meta.dirname, "..", "..", "..");
    const providers = await generate(path.join(root, "providers"));
    const leaked: string[] = [];

    for (const [providerID, provider] of Object.entries(providers)) {
      for (const [modelID, model] of Object.entries(provider.models)) {
        const encoded = stable(model);
        if (encoded.includes("base_model") || encoded.includes("base_model_omit")) {
          leaked.push(`${providerID}/${modelID}`);
        }
      }
    }

    expect(leaked).toEqual([]);
  });

  test("repository provider JSON excludes model-only metadata", async () => {
    const root = path.join(import.meta.dirname, "..", "..", "..");
    const providers = await generate(path.join(root, "providers"));
    const modelOnlyFields = ["benchmarks", "license", "links", "weights"];
    const leaked: string[] = [];

    for (const [providerID, provider] of Object.entries(providers)) {
      for (const [modelID, model] of Object.entries(provider.models)) {
        const leakedFields = modelOnlyFields.filter((field) => field in model);
        if (leakedFields.length > 0) {
          leaked.push(`${providerID}/${modelID}: ${leakedFields.join(", ")}`);
        }
      }
    }

    expect(leaked).toEqual([]);
  });

  test("repository model metadata avoids provider-only namespaces", async () => {
    const root = path.join(import.meta.dirname, "..", "..", "..");
    const providerNamespaces = [
      "amazon-bedrock",
      "llama",
      "opencode",
      "tencent-tokenhub",
      "zai",
    ];
    const namespaceDirs = providerNamespaces.filter((namespace) =>
      existsSync(path.join(root, "models", namespace))
    );
    const baseModelRefs: string[] = [];

    for await (const file of new Bun.Glob("providers/**/*.toml").scan({
      cwd: root,
    })) {
      const text = await Bun.file(path.join(root, file)).text();
      const match = /^base_model = "([^/"]+)\//m.exec(text);
      if (match?.[1] !== undefined && providerNamespaces.includes(match[1])) {
        baseModelRefs.push(file);
      }
    }

    expect(namespaceDirs).toEqual([]);
    expect(baseModelRefs).toEqual([]);
  });

  test("repository open-weight model metadata includes weights links", async () => {
    const root = path.join(import.meta.dirname, "..", "..", "..");
    const catalog = await generateCatalog(root);
    const missingWeights: string[] = [];
    const closedWithWeights: string[] = [];

    for (const [modelID, model] of Object.entries(catalog.models)) {
      const hasWeights = (model.weights?.length ?? 0) > 0;
      if (model.open_weights === true && !hasWeights) {
        missingWeights.push(modelID);
      }
      if (model.open_weights !== true && hasWeights) {
        closedWithWeights.push(modelID);
      }
    }

    expect(missingWeights).toEqual([]);
    expect(closedWithWeights).toEqual([]);
  });

  test("repository benchmark metadata is sourced", async () => {
    const root = path.join(import.meta.dirname, "..", "..", "..");
    const catalog = await generateCatalog(root);
    const unsourced: string[] = [];

    for (const [modelID, model] of Object.entries(catalog.models)) {
      for (const benchmark of model.benchmarks ?? []) {
        if (benchmark.source === undefined) {
          unsourced.push(`${modelID}: ${benchmark.name}`);
        }
      }
    }

    expect(unsourced).toEqual([]);
  });

  test("repository benchmark names are normalized", async () => {
    const root = path.join(import.meta.dirname, "..", "..", "..");
    const catalog = await generateCatalog(root);
    const qualifiedNames: string[] = [];

    for (const [modelID, model] of Object.entries(catalog.models)) {
      for (const benchmark of model.benchmarks ?? []) {
        if (/\s\([^)]+\)$/.test(benchmark.name)) {
          qualifiedNames.push(`${modelID}: ${benchmark.name}`);
        }
      }
    }

    expect(qualifiedNames).toEqual([]);
  });

  test("legacy_shape and legacy_interleaved are published in v1 and never in v2", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/provider/provider.toml", providerToml("Provider"));
      await write(
        root,
        "providers/provider/models/model.toml",
        `schema = 2
name = "Lab Model"
description = "Example model for catalog generation and inheritance tests"
open_weights = true
release_date = "2026-01-02"

[modalities]
input = ["text"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = false }

[limit]
context = 400_000
output = 128_000

[api.responses]
base_url = "https://example.com/v1"
sdk = { aisdk = "@ai-sdk/openai" }
legacy_shape = "responses"
legacy_interleaved = true

[cost.text.input]
price = 1

[cost.text.output]
price = 2
`,
      );

      const providers = await generate(path.join(root, "providers"));
      expect(providers.provider?.models.model?.provider).toEqual({
        npm: "@ai-sdk/openai",
        api: "https://example.com/v1",
        shape: "responses",
      });
      expect(providers.provider?.models.model?.interleaved).toBe(true);

      const providersV2 = await generateV2(path.join(root, "providers"));
      expect(providersV2.provider?.models.model?.api).toEqual({
        responses: {
          base_url: "https://example.com/v1",
          sdk: { aisdk: "@ai-sdk/openai" },
          capabilities: { tools: { updates: [], async: false } },
        },
      });
      expect(JSON.stringify(providersV2)).not.toContain("legacy_shape");
      expect(JSON.stringify(providersV2)).not.toContain("legacy_interleaved");
    });
  });

  test("web search prices are published in v2 and never in v1", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/provider/provider.toml", providerToml("Provider"));
      await write(
        root,
        "providers/provider/models/model.toml",
        `schema = 2
name = "Lab Model"
description = "Example model for catalog generation and inheritance tests"
open_weights = true
release_date = "2026-01-02"

[modalities]
input = ["text"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = false }

[limit]
context = 400_000
output = 128_000

[cost.text.input]
price = 1

[cost.text.output]
price = 2

[cost.web_search]
price = 10

[[cost.web_search.overrides]]
when = { search_context_size = { equals = "high" } }
price = 25
`,
      );

      const providers = await generate(path.join(root, "providers"));
      expect(providers.provider?.models.model?.cost).toEqual({ input: 1, output: 2 });

      const providersV2 = await generateV2(path.join(root, "providers"));
      expect(providersV2.provider?.models.model?.cost?.web_search).toEqual({
        price: 10,
        overrides: [{ when: { search_context_size: { equals: "high" } }, price: 25 }],
      });
    });
  });
});

describe("model API tables", () => {
  const model = (api = "", tools = "{ supported = false }") => `schema = 2
name = "Lab Model"
description = "Example model for catalog generation and inheritance tests"
open_weights = true
release_date = "2026-01-02"

[modalities]
input = ["text"]
output = ["text"]

[capabilities]
tools = ${tools}
reasoning = { supported = false }

[limit]
context = 400_000
output = 128_000
${api}
[cost.text.input]
price = 1

[cost.text.output]
price = 2
`;
  const provider = (extra = "") => `name = "Gateway"
npm = "@ai-sdk/openai-compatible"
api = "https://example.com/v1"
env = ["API_KEY"]
doc = "https://example.com/models"
${extra}`;

  test("every table is published in order, filled in from the provider default", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/gateway/provider.toml", provider('opencodeai = "@opencode/ai/providers/openai-compatible"\n'));
      await write(
        root,
        "providers/gateway/models/model.toml",
        model(`
[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }

[api.images]
base_url = "https://images.example.com/v1"
sdk = { aisdk = "@ai-sdk/openai", opencodeai = "@opencode/ai/protocols/openai-images" }
`),
      );
      await write(root, "providers/gateway/models/plain.toml", model());

      const providersV2 = await generateV2(path.join(root, "providers"));
      const api = providersV2.gateway?.models.model?.api;
      expect(Object.entries(api ?? {})).toEqual([
        [
          "chat-completions",
          {
            base_url: "https://example.com/v1",
            sdk: { aisdk: "@ai-sdk/openai-compatible", opencodeai: "@opencode/ai/providers/openai-compatible" },
            compatibility: { reasoning_field: "reasoning_content" },
          },
        ],
        [
          "images",
          {
            base_url: "https://images.example.com/v1",
            sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/protocols/openai-images" },
          },
        ],
      ]);
      // A model without tables keeps the provider's default API.
      expect(providersV2.gateway?.models.plain?.api).toEqual({
        "chat-completions": {
          base_url: "https://example.com/v1",
          sdk: { aisdk: "@ai-sdk/openai-compatible", opencodeai: "@opencode/ai/providers/openai-compatible" },
        },
      });

      // v1 reads the provider as before and only the model's first table.
      const providers = await generate(path.join(root, "providers"));
      expect(providers.gateway).not.toHaveProperty("opencodeai");
      expect(providers.gateway?.models.model?.interleaved).toEqual({ field: "reasoning_content" });
      expect(providers.gateway?.models.model?.provider).toBeUndefined();
    });
  });

  test("without a provider opencodeai, only tables naming their own get an OpenCode package", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/openai/provider.toml", providerToml("OpenAI"));
      await write(
        root,
        "providers/openai/models/model.toml",
        model('\n[api.chat-completions]\n\n[api.responses]\nsdk = { opencodeai = "@opencode/ai/providers/openai/responses" }\n'),
      );
      await write(root, "providers/openai/models/plain.toml", model());

      const models = (await generateV2(path.join(root, "providers"))).openai?.models;
      expect(models?.model?.api).toEqual({
        "chat-completions": { base_url: "https://api.openai.com/v1", sdk: { aisdk: "@ai-sdk/openai" } },
        responses: {
          base_url: "https://api.openai.com/v1",
          sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai/responses" },
        },
      });
      expect(models?.plain?.api).toEqual({
        responses: { base_url: "https://api.openai.com/v1", sdk: { aisdk: "@ai-sdk/openai" } },
      });
    });
  });

  test('"none" leaves a package out instead of filling it in', async () => {
    await withFixture(async (root) => {
      await write(root, "providers/gateway/provider.toml", provider('opencodeai = "@opencode/ai/providers/openai-compatible"\n'));
      await write(
        root,
        "providers/gateway/models/model.toml",
        model(`
[api.systemone]
sdk = { aisdk = "none", opencodeai = "@opencode/ai/providers/typesafe-ai" }

[api.images]
sdk = { opencodeai = "none" }
`),
      );
      await write(root, "providers/silent/provider.toml", providerToml("Silent") + 'opencodeai = "none"\n');
      await write(root, "providers/silent/models/model.toml", model("\n[api.chat-completions]\n"));

      const providersV2 = await generateV2(path.join(root, "providers"));
      expect(providersV2.gateway?.models.model?.api).toEqual({
        systemone: { base_url: "https://example.com/v1", sdk: { opencodeai: "@opencode/ai/providers/typesafe-ai" } },
        images: { base_url: "https://example.com/v1", sdk: { aisdk: "@ai-sdk/openai-compatible" } },
      });
      // A provider-level "none" fills in nothing.
      expect(providersV2.silent?.models.model?.api).toEqual({
        "chat-completions": { base_url: "https://api.openai.com/v1", sdk: { aisdk: "@ai-sdk/openai" } },
      });

      // v1 never sees "none": the model keeps the provider's npm.
      const providers = await generate(path.join(root, "providers"));
      expect(providers.gateway?.models.model?.provider).toBeUndefined();
      expect(JSON.stringify(providers)).not.toContain('"none"');
    });
  });

  test("a provider's opencodeai applies to models without tables", async () => {
    await withFixture(async (root) => {
      await write(
        root,
        "providers/cohere/provider.toml",
        `name = "Cohere"
npm = "@ai-sdk/openai-compatible"
api = "https://api.cohere.ai/compatibility/v1"
env = ["COHERE_API_KEY"]
doc = "https://docs.cohere.com/docs/models"
opencodeai = "@opencode/ai/providers/cohere"
`,
      );
      await write(root, "providers/cohere/models/model.toml", model());
      await write(root, "providers/silent/provider.toml", providerToml("Silent") + 'opencodeai = "none"\n');
      await write(root, "providers/silent/models/model.toml", model());

      const providersV2 = await generateV2(path.join(root, "providers"));
      expect(providersV2.cohere?.models.model?.api).toEqual({
        "chat-completions": {
          base_url: "https://api.cohere.ai/compatibility/v1",
          sdk: { aisdk: "@ai-sdk/openai-compatible", opencodeai: "@opencode/ai/providers/cohere" },
        },
      });
      expect(providersV2.silent?.models.model?.api).toEqual({
        responses: { base_url: "https://api.openai.com/v1", sdk: { aisdk: "@ai-sdk/openai" } },
      });

      const providers = await generate(path.join(root, "providers"));
      expect(providers.cohere).not.toHaveProperty("opencodeai");
    });
  });

  test("a provider's opencodeai only fills APIs that take the provider's aisdk", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/gateway/provider.toml", provider('opencodeai = "@opencode/ai/providers/openai-compatible"\n'));
      await write(
        root,
        "providers/gateway/models/tables.toml",
        model(`
[api.chat-completions]

[api.fim]
sdk = { aisdk = "@ai-sdk/openai-compatible" }

[api.messages]
sdk = { aisdk = "@ai-sdk/anthropic" }

[api.responses]
sdk = { aisdk = "@ai-sdk/openai", opencodeai = "@opencode/ai/providers/openai-compatible/responses" }

[api.systemone]
sdk = { aisdk = "none" }
`),
      );

      const models = (await generateV2(path.join(root, "providers"))).gateway?.models;
      const inherited = { aisdk: "@ai-sdk/openai-compatible", opencodeai: "@opencode/ai/providers/openai-compatible" };
      expect(models?.tables?.api).toEqual({
        "chat-completions": { base_url: "https://example.com/v1", sdk: inherited },
        fim: { base_url: "https://example.com/v1", sdk: inherited },
        messages: { base_url: "https://example.com/v1", sdk: { aisdk: "@ai-sdk/anthropic" } },
        responses: {
          base_url: "https://example.com/v1",
          sdk: { aisdk: "@ai-sdk/openai", opencodeai: "@opencode/ai/providers/openai-compatible/responses" },
        },
        // `aisdk = "none"` names the table's own (absent) package, so nothing is inherited.
        systemone: { base_url: "https://example.com/v1", sdk: {} },
      });
    });
  });

  test("a table's path is published in v2 and never in v1", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/gateway/provider.toml", provider());
      await write(
        root,
        "providers/gateway/models/model.toml",
        model(`
[api.systemone]
base_url = "https://decide.example.com/v1"
path = "/decisions"
`),
      );

      const v1 = await generate(path.join(root, "providers"));
      expect(v1.gateway?.models.model?.provider).toEqual({ api: "https://decide.example.com/v1" });
      expect(JSON.stringify(v1)).not.toContain("/decisions");

      const v2 = await generateV2(path.join(root, "providers"));
      expect(v2.gateway?.models.model?.api).toEqual({
        systemone: {
          base_url: "https://decide.example.com/v1",
          path: "/decisions",
          sdk: { aisdk: "@ai-sdk/openai-compatible" },
        },
      });
    });
  });

  test("tool details are published on each API, a table's values replacing the model's", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/gateway/provider.toml", provider());
      await write(
        root,
        "providers/gateway/models/model.toml",
        model(
          `
[api.chat-completions]

[api.responses]
capabilities = { tools = { choice = ["auto"], search = true, updates = ["add", "remove", "replace"], async = true } }

[api.messages]
capabilities = { tools = { strict = false } }
`,
          '{ supported = true, strict = true, choice = ["auto", "none", "required", "tool"] }',
        ),
      );
      await write(root, "providers/gateway/models/plain.toml", model("", "{ supported = true, search = true }"));

      const models = (await generateV2(path.join(root, "providers"))).gateway?.models;
      expect(models?.model?.capabilities.tools).toEqual({ supported: true });
      const tools = Object.fromEntries(
        Object.entries(models?.model?.api ?? {}).map(([protocol, entry]) => [protocol, entry.capabilities?.tools]),
      );
      expect(tools).toEqual({
        "chat-completions": { strict: true, choice: ["auto", "none", "required", "tool"], updates: [], async: false },
        responses: { strict: true, choice: ["auto"], search: true, updates: ["add", "remove", "replace"], async: true },
        messages: { strict: false, choice: ["auto", "none", "required", "tool"], updates: [], async: false },
      });
      // Without tables, the provider's default API takes the model's values.
      expect(models?.plain?.api["chat-completions"]?.capabilities).toEqual({ tools: { search: true, updates: [], async: false } });
    });
  });

  test("rejects API tool details on a model without tools", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/gateway/provider.toml", provider());
      await write(
        root,
        "providers/gateway/models/model.toml",
        model(`\n[api.responses]\ncapabilities = { tools = { search = true } }\n`),
      );
      await expect(generateV2(path.join(root, "providers"))).rejects.toThrow("doesn't support tools");
    });
  });

  test("rejects a path that doesn't start with /", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/gateway/provider.toml", provider());
      await write(root, "providers/gateway/models/model.toml", model(`\n[api.systemone]\npath = "decisions"\n`));
      await expect(generateV2(path.join(root, "providers"))).rejects.toThrow("Must start with /");
    });
  });

  test("rejects an opencodeai that isn't an @opencode/ai entry point", async () => {
    await withFixture(async (root) => {
      await write(root, "providers/gateway/provider.toml", provider('opencodeai = "@opencode/ai/openai"\n'));
      await write(root, "providers/gateway/models/model.toml", model());
      await expect(generateV2(path.join(root, "providers"))).rejects.toThrow("@opencode/ai/providers/");
    });
  });
});

function providerToml(name: string) {
  return `name = "${name}"
npm = "@ai-sdk/openai"
env = ["API_KEY"]
doc = "https://example.com/models"
`;
}

function modelMetadataToml() {
  return `schema = 2
name = "Lab Model"
description = "Example model for catalog generation and inheritance tests"
family = "gpt"
release_date = "2026-01-02"
last_updated = "2026-01-03"
knowledge = "2025-12"
open_weights = true
license = "Example License"

[modalities]
input = ["text", "image"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = true }
temperature = false
top_p = false
top_k = false

[limit]
context = 400_000
input = 272_000
output = 128_000

[[links]]
label = "Model card"
url = "https://example.com/model"
type = "model_card"

[[weights]]
label = "Weights"
url = "https://huggingface.co/lab/model"
format = "safetensors"

[[benchmarks]]
name = "SWE-Bench Verified"
score = 71.2
metric = "resolved"
harness = "Example Harness"
variant = "high"
dataset = "verified"
version = "1"
source = "https://example.com/benchmarks"
`;
}

function providerFieldsToml() {
  return `schema = 2
name = "Lab Model"
description = "Example model for catalog generation and inheritance tests"
family = "gpt"
release_date = "2026-01-02"
last_updated = "2026-01-03"
knowledge = "2025-12"
open_weights = true

[modalities]
input = ["text", "image"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = true }
structured_output = true
temperature = false

[limit]
context = 400_000
input = 272_000
output = 128_000
`;
}
