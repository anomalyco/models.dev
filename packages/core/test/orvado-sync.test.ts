import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { syncProvider } from "../src/sync/index.js";
import { ALIAS_IDS, MIN_LIVE_MODELS, OrvadoResponse, orvado, type OrvadoModel } from "../src/sync/providers/orvado.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function padFeed(models: OrvadoModel[]): OrvadoModel[] {
  const result = [...models];
  let idx = 0;
  while (result.length < MIN_LIVE_MODELS) {
    result.push({
      id: `dreamina-seedance-2-0-260128` === `pad-${idx}` ? `pad-extra-${idx}` : `pad-model-${idx}`,
      modality: "text",
      capabilities: ["tools", "structured_outputs"],
      pricing: { unit: "per_1m_tokens", input_per_1m_usd: 1, output_per_1m_usd: 2 },
    });
    idx++;
  }
  return result;
}

test("rejects truncated and duplicate Orvado feeds", () => {
  expect(() => OrvadoResponse.parse({ data: [] })).toThrow(/fewer than/);
  const dup = padFeed([
    {
      id: "gpt-6-astra",
      modality: "text",
      pricing: { unit: "per_1m_tokens", input_per_1m_usd: 1.5, output_per_1m_usd: 7.5 },
    },
    {
      id: "gpt-6-astra",
      modality: "text",
      pricing: { unit: "per_1m_tokens", input_per_1m_usd: 1.5, output_per_1m_usd: 7.5 },
    },
  ]);
  expect(() => OrvadoResponse.parse({ data: dup })).toThrow(/duplicate model IDs/);
});

test("updates text, image, and video pricing while preserving hand-authored controls and skipping aliases", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "orvado-sync-test-"));
  roots.push(root);
  const catalogModels = path.resolve(import.meta.dir, "../../../models");
  await symlink(catalogModels, path.join(root, "models"));
  const modelsDir = path.join(root, "providers/orvado/models");
  await mkdir(modelsDir, { recursive: true });
  await writeFile(
    path.join(root, "providers/orvado/provider.toml"),
    `name = "Orvado"\nenv = ["ORVADO_API_KEY"]\nnpm = "@ai-sdk/openai-compatible"\nopencodeai = "@opencode/ai/providers/openai-compatible"\napi = "https://orvado.dev/v1"\ndoc = "https://orvado.dev/v1/pricing"\n`,
  );

  await writeFile(
    path.join(modelsDir, "claude-opus-5-5.toml"),
    `# Custom header\nschema = 2\nbase_model = "anthropic/claude-opus-5-5"\n\n[capabilities]\nreasoning = { supported = true, effort = ["low", "medium", "high", "xhigh", "max"] }\nstructured_output = true\ncache = { explicit = { ttl = ["5m", "1h"] } }\n\n[cost.text.input]\nprice = 2\ncache = { read = 0.1, write = { "5m" = 2, "1h" = 3 } }\n\n[cost.text.output]\nprice = 10\n`,
  );
  await writeFile(
    path.join(modelsDir, "gpt-6-astra.toml"),
    `# GPT header\nschema = 2\nbase_model = "openai/gpt-6-astra"\n\n[capabilities]\nreasoning = { supported = true, effort = ["low", "medium", "high", "xhigh"] }\nstructured_output = true\ncache = { implicit = true }\n\n[cost.text.input]\nprice = 1.5\ncache = { read = 0.15, write = 1.875 }\n\n[cost.text.output]\nprice = 7.5\n`,
  );
  await writeFile(
    path.join(modelsDir, "gpt-image-2.6-sunburst.toml"),
    `# Image header\nschema = 2\nv2_only = true\nbase_model = "openai/gpt-image-2.6-sunburst"\n\n[api.images]\nbase_url = "https://orvado.dev/v1"\nsdk = { aisdk = "@ai-sdk/openai-compatible", opencodeai = "@opencode/ai/providers/openai-compatible/images" }\n\n[cost.image.output]\nunit = "image"\nprice = 0.05\n`,
  );
  await writeFile(
    path.join(modelsDir, "seedance-2.6.toml"),
    `# Video header\nschema = 2\nv2_only = true\nbase_model = "bytedance-seed/seedance-2.6"\n\n[api.videos]\nbase_url = "https://orvado.dev/v1"\nsdk = { aisdk = "none", opencodeai = "none" }\n\n[cost.video.output]\nunit = "second"\nprice = 0.3\n`,
  );

  const feed: OrvadoModel[] = padFeed([
    {
      id: "claude-opus-5-5",
      modality: "text",
      capabilities: ["tools", "structured_outputs", "reasoning"],
      pricing: {
        unit: "per_1m_tokens",
        input_per_1m_usd: 1,
        output_per_1m_usd: 5,
        cache_read_per_1m_usd: 0.05,
        cache_write_5m_per_1m_usd: 1.25,
        cache_write_1h_per_1m_usd: 2,
      },
    },
    {
      id: "gpt-6-astra",
      modality: "text",
      capabilities: ["tools", "structured_outputs", "reasoning"],
      pricing: {
        unit: "per_1m_tokens",
        input_per_1m_usd: 1.5,
        output_per_1m_usd: 7.5,
        cache_read_per_1m_usd: 0.15,
        cache_write_5m_per_1m_usd: 1.875,
        cache_write_1h_per_1m_usd: 1.875,
        tiers: [
          {
            input_token_threshold: 272001,
            input_per_1m_usd: 3,
            output_per_1m_usd: 11.25,
            cache_read_per_1m_usd: 0.3,
            cache_write_5m_per_1m_usd: 3.75,
            cache_write_1h_per_1m_usd: 3.75,
          },
        ],
      },
    },
    {
      id: "gpt-image-2.6-sunburst",
      modality: "image",
      pricing: { unit: "per_image", per_image_usd: 0.02 },
    },
    {
      id: "seedance-2.6",
      modality: "video",
      pricing: {
        unit: "per_second",
        per_second_usd: 0.222,
        base_resolution: "720p",
        resolution_prices_usd: {
          "720p": 0.222,
          "720p+vin": 0.133,
          "1080p": 0.549,
          "1080p+vin": 0.329,
          "4k": 0.882,
          "4k+vin": 0.545,
        },
      },
    },
    {
      id: "dreamina-seedance-2-6-261215",
      modality: "video",
      pricing: { unit: "per_second", per_second_usd: 0.222 },
    },
  ]);

  const provider = { ...orvado, modelsDir, fetchModels: async () => ({ data: feed }) };
  const dryWithIssues = await syncProvider(provider, { dryRun: true, openIssues: true });
  // Alias must not generate a missing-model issue notice.
  expect(ALIAS_IDS.has("dreamina-seedance-2-6-261215")).toBe(true);
  expect(dryWithIssues.notices.some((n) => n.includes("dreamina-seedance-2-6-261215"))).toBe(false);

  const result = await syncProvider(provider, { dryRun: false, openIssues: false });
  expect(result.updated).toBe(4);
  expect(result.created).toBe(0);
  expect(result.deleted).toBe(0);

  const claude = await readFile(path.join(modelsDir, "claude-opus-5-5.toml"), "utf8");
  expect(claude).toContain("# Custom header");
  expect(claude).toContain('effort = ["low", "medium", "high", "xhigh", "max"]');
  expect(claude).toContain('write = { "5m" = 1.25, "1h" = 2 }');

  const gpt = await readFile(path.join(modelsDir, "gpt-6-astra.toml"), "utf8");
  expect(gpt).toContain("gt = 272_000");
  expect(gpt).toContain("price = 11.25");

  const img = await readFile(path.join(modelsDir, "gpt-image-2.6-sunburst.toml"), "utf8");
  expect(img).toContain("price = 0.02");
  expect(img).toContain("@opencode/ai/providers/openai-compatible/images");

  const vid = await readFile(path.join(modelsDir, "seedance-2.6.toml"), "utf8");
  expect(vid).toContain("price = 0.222");
  expect(vid).toContain('equals = "1080p"');
  expect(vid).toContain('equals = "4k"');
  expect(vid).toContain("input_video = { equals = true }");
  expect(vid).toContain("price = 0.133");
  expect(vid).toContain("price = 0.329");
  expect(vid).toContain("price = 0.545");

  // Second dry-run must be completely clean (idempotent).
  const second = await syncProvider(provider, { dryRun: true });
  expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 4 });

  // Dropping cache prices removes bare `{ implicit = true }` but preserves hand-authored explicit cache details.
  const noCacheFeed: OrvadoModel[] = padFeed([
    {
      id: "claude-opus-5-5",
      modality: "text",
      capabilities: ["tools", "structured_outputs", "reasoning"],
      pricing: { unit: "per_1m_tokens", input_per_1m_usd: 1, output_per_1m_usd: 5 },
    },
    {
      id: "gpt-6-astra",
      modality: "text",
      capabilities: ["tools", "structured_outputs", "reasoning"],
      pricing: { unit: "per_1m_tokens", input_per_1m_usd: 1.5, output_per_1m_usd: 7.5 },
    },
  ]);
  const noCacheProvider = { ...orvado, modelsDir, fetchModels: async () => ({ data: noCacheFeed }) };
  await syncProvider(noCacheProvider, { dryRun: false, openIssues: false });
  const claudeAfter = await readFile(path.join(modelsDir, "claude-opus-5-5.toml"), "utf8");
  expect(claudeAfter).toContain('cache = { explicit = { ttl = ["5m", "1h"] } }');
  const gptAfter = await readFile(path.join(modelsDir, "gpt-6-astra.toml"), "utf8");
  expect(gptAfter).not.toContain("cache = { implicit = true }");
});
