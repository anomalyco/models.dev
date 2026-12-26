import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider } from "../src/sync/index.js";
import { neon } from "../src/sync/providers/neon.js";

const PROVIDER_TOML = `name = "Neon"
npm = "@ai-sdk/openai-compatible"
opencodeai = "@opencode/ai/providers/openai-compatible"
api = "https://example.test/v1"
env = ["NEON_AI_GATEWAY_BASE_URL"]
doc = "https://neon.com/docs"
`;

const LABS: Record<string, string> = {
  "openai/gpt-6.1-terra": `schema = 2
name = "GPT-6.1 Terra"
description = "Fixture lab model"
family = "gpt-terra"
open_weights = false
release_date = "2026-10-26"

[modalities]
input = ["text"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = true }
temperature = true
top_p = true
top_k = false

[limit]
context = 1_050_000
output = 128_000
`,
  "google/gemini-3-pro-image": `schema = 2
type = "image"
name = "Nano Banana Pro"
description = "Fixture image model"
family = "nano-banana-pro"
open_weights = false
release_date = "2026-05-28"

[modalities]
input = ["text", "image/png"]
output = ["text", "image/png"]

[capabilities]
tools = { supported = false }
reasoning = { supported = true }
temperature = true
top_p = true
top_k = true

[limit]
context = 65_536
output = 32_768
`,
  "alibaba/qwen3.5-4b": `schema = 2
name = "Qwen3.5 4B"
description = "Fixture chat model"
family = "qwen"
open_weights = true
release_date = "2026-03-02"

[modalities]
input = ["text"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = true }
temperature = true
top_p = true
top_k = true

[limit]
context = 262_144
output = 81_920
`,
  "zhipuai/glm-5.4": `schema = 2
name = "GLM-5.4"
description = "Fixture lab model"
family = "glm"
open_weights = false
release_date = "2026-11-23"

[modalities]
input = ["text"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = true }
temperature = true
top_p = true
top_k = true

[limit]
context = 1_000_000
output = 131_072
`,
  "google/gemini-helium": `schema = 2
name = "Gemini Helium"
description = "Fixture lab model"
family = "gemini"
open_weights = false
release_date = "2026-12-18"

[modalities]
input = ["text"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = true }
temperature = false
top_p = false
top_k = false

[limit]
context = 1_048_576
output = 65_536
`,
};

const FILES: Record<string, string> = {
  "gpt-6-1-terra.toml": `# Keep this header.
schema = 2
base_model = "openai/gpt-6.1-terra"

[capabilities]
reasoning = { supported = true, effort = ["none", "low", "medium", "high", "xhigh"] }
structured_output = true
cache = { implicit = true }

[api.responses]
base_url = "\${NEON}/openai/v1"
sdk = { aisdk = "@ai-sdk/openai" }

[cost.text.input]
price = 99

[cost.text.output]
price = 99
`,
  "gemini-3-pro-image.toml": `# Keep this image header.
schema = 2
base_model = "google/gemini-3-pro-image"

[capabilities]
reasoning = { supported = true, effort = ["low", "medium", "high"] }
structured_output = true

[api.chat-completions]

[cost.text.input]
price = 2

[cost.text.output]
price = 12

[cost.image.output]
price = 120
`,
  "openjev-qwen35-4b.toml": `# Keep this decision header.
schema = 2
v2_only = true
base_model = "alibaba/qwen3.5-4b"
type = "decision"
name = "OpenJev (Qwen 3.5 4B)"
family = "openjev"
description = "Fixture decision model"
release_date = "2026-10-01"

[modalities]
input = ["text", "image/png", "image/jpeg"]
output = ["decision"]

[capabilities]
structured_output = true
tools = { supported = false }
reasoning = { supported = false }
temperature = false
top_p = false
top_k = false

[limit]
context = 131_072
output = 0

[api.systemone]
base_url = "\${NEON}/typesafe/v1"
sdk = { aisdk = "@ai-sdk/typesafe-ai" }

[cost.text.input]
price = 0.042

[cost.text.output]
price = 0
`,
  "glm-5-4.toml": `# Keep this header.
schema = 2
base_model = "zhipuai/glm-5.4"

[capabilities]
reasoning = { supported = true, effort = ["low", "high", "max"] }
structured_output = true

[cost.text.input]
price = 7

[cost.text.output]
price = 9
`,
  "gemini-helium.toml": `# Keep this header.
schema = 2
base_model = "google/gemini-helium"

[limit]
output = 8_192

[capabilities]
reasoning = { supported = true }
structured_output = true

[cost.text.input]
price = 1.5

[cost.text.output]
price = 7.5
`,
};

function fixture(rows = 20) {
  const models: Record<string, unknown> = {
    "gpt-6-1-terra": {
      id: "gpt-6-1-terra",
      lab: "openai",
      cost: {
        input: 1,
        output: 5,
        cache_read: 0.05,
        cache_write: 1.25,
        tiers: [{ input: 2, output: 7.5, cache_read: 0.1, cache_write: 2.5, tier: { type: "context", size: 272_000 } }],
      },
      limit: { context: 1_050_000, input: 922_000, output: 128_000 },
      modalities: { input: ["text"], output: ["text"] },
    },
    "gemini-3-pro-image": {
      id: "gemini-3-pro-image",
      lab: "google",
      cost: { input: 2, output: 12, output_image: 120 },
      limit: { context: 65_536, output: 32_768 },
      modalities: { input: ["text", "image"], output: ["text", "image"] },
    },
    "openjev-qwen35-4b": {
      id: "openjev-qwen35-4b",
      lab: "alibaba",
      type: "decision",
      cost: { input: 0.042 },
      limit: { context: 131_072 },
    },
    "glm-5-4": {
      id: "glm-5-4",
      lab: "zhipuai",
      cost: { input: 0, output: 0 },
      limit: { context: 1_048_576, output: 262_144 },
      modalities: { input: ["text"], output: ["text"] },
    },
    "gemini-helium": {
      id: "gemini-helium",
      lab: "google",
      cost: { input: 1.5, output: 7.5, cache_read: 0.075 },
      limit: { context: 1_000_000 },
      modalities: { input: ["text"], output: ["text"] },
    },
  };
  for (let i = Object.keys(models).length; i < rows; i++) {
    models[`dummy-${i}`] = { id: `dummy-${i}`, lab: "openai" };
  }
  return { neon: { models } };
}

test("neon sync rejects a truncated catalog", () => {
  expect(() => neon.parseModels(fixture(19))).toThrow(/expected at least 20/);
});

test("neon sync updates prices/limits, preserves hand-authored fields, and is idempotent", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "neon-sync-"));
  try {
    const modelsDir = path.join(root, "providers", "neon", "models");
    await mkdir(modelsDir, { recursive: true });
    await mkdir(path.join(root, "providers", "neon"), { recursive: true });
    await writeFile(path.join(root, "providers", "neon", "provider.toml"), PROVIDER_TOML);
    for (const [id, text] of Object.entries(LABS)) {
      const file = path.join(root, "models", `${id}.toml`);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text);
    }
    for (const [file, text] of Object.entries(FILES)) {
      await writeFile(path.join(modelsDir, file), text);
    }

    const provider = {
      ...neon,
      modelsDir,
      fetchModels: async () => fixture(),
    };
    const first = await syncProvider(provider, { dir: root });
    expect(first.updated).toBe(3);

    const terra = await readFile(path.join(modelsDir, "gpt-6-1-terra.toml"), "utf8");
    expect(terra).toContain("# Keep this header.");
    expect(terra).toContain("reasoning = { supported = true");
    expect(terra).toContain("cache = { implicit = true }");
    expect(terra).toContain("[api.responses]");
    expect(terra).toContain("price = 1");
    expect(terra).toContain("price = 5");
    expect(terra).toContain("input = 922_000");
    expect(terra).not.toContain("context = 1_050_000");
    expect(terra).not.toContain("output = 128_000");

    expect(await readFile(path.join(modelsDir, "gemini-3-pro-image.toml"), "utf8")).toBe(FILES["gemini-3-pro-image.toml"]);
    expect(await readFile(path.join(modelsDir, "openjev-qwen35-4b.toml"), "utf8")).toBe(FILES["openjev-qwen35-4b.toml"]);

    const glm = await readFile(path.join(modelsDir, "glm-5-4.toml"), "utf8");
    expect(glm).toContain("price = 7");
    expect(glm).toContain("price = 9");
    expect(glm).toContain("context = 1_048_576");
    expect(glm).toContain("output = 262_144");
    expect(first.notices.some((notice) => notice.includes("glm-5-4") && notice.includes("placeholder"))).toBe(true);

    const helium = await readFile(path.join(modelsDir, "gemini-helium.toml"), "utf8");
    expect(helium).toContain("context = 1_000_000");
    expect(helium).toContain("output = 8_192");

    const second = await syncProvider(provider, { dir: root });
    expect(second.created).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.deleted).toBe(0);
    expect(second.unchanged).toBe(5);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
