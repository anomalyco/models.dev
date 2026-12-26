import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider } from "../src/sync/index.js";
import {
  buildModelHubVideoCost,
  buildModelHubVideoModel,
  fetchModelHubModels,
  modelhub,
  parseModelHubModels,
  type ModelHubVideoModel,
} from "../src/sync/providers/modelhub.js";

function videoTier(resolution: string, credits: number) {
  const usd = Number((credits / 600).toFixed(6));
  return {
    spec: resolution,
    resolution,
    credits_min: credits,
    credits_max: credits,
    cny_min: Number((credits / 100).toFixed(4)),
    cny_max: Number((credits / 100).toFixed(4)),
    usd_min: usd,
    usd_max: usd,
  };
}

function videoModel(
  slug: string,
  tiers: Array<[string, number]>,
  name = slug,
): ModelHubVideoModel {
  return {
    slug,
    name,
    modality: "video",
    unit: "second",
    pricing: {
      kind: "per_second",
      unit: "second",
      tiers: tiers.map(([resolution, credits]) => videoTier(resolution, credits)),
    },
  };
}

function samplePayload(extraModels: Record<string, unknown>[] = []) {
  const videos = [
    videoModel("seedance-2.0", [["480p", 27], ["720p", 30], ["1080p", 100], ["2160p", 250], ["4k", 250]]),
    videoModel("seedance-2.0-fast", [["480p", 21], ["720p", 25], ["1080p", 49], ["2k", 69], ["4k", 89]]),
    videoModel("seedance-2.0-mini", [["480p", 15], ["720p", 15], ["1080p", 39], ["2k", 49], ["4k", 69]]),
    videoModel("seedance-2.5", [["480p", 36], ["720p", 44], ["1080p", 115], ["4k", 260]]),
    videoModel("seedance-2.5-flash", [["480p", 22], ["720p", 28]]),
  ];
  const models = [
    ...videos,
    {
      slug: "gpt-image-2",
      name: "GPT Image 2",
      modality: "image",
      unit: "image",
      pricing: { kind: "per_image", unit: "image", tiers: [] },
    },
    ...extraModels,
  ];
  const videoCount = models.filter((model) => model.modality === "video").length;
  return {
    schema_version: "1.0",
    service: "ModelHub",
    currency: {
      credit_unit: "credit",
      international: {
        currency: "USD",
        symbol: "$",
        credits_per_unit: 600,
      },
    },
    counts: {
      total: models.length,
      video: videoCount,
    },
    models,
  };
}

function canonicalText(id: string) {
  return Bun.file(path.join(import.meta.dirname, "..", "..", "..", "models", `${id}.toml`)).text();
}

test("ModelHub is registered for scheduled and aggregator sync runs", () => {
  expect(providers.modelhub).toBe(modelhub);
  expect(groups.aggregators).toContain("modelhub");
  expect(modelhub.skipCreates).toBe(true);
  expect(modelhub.trackMissingModels).toBe(false);
  expect(modelhub.deleteMissing).toBe(true);
});

test("builds per-second USD video pricing with 720p default, grouped equal overrides, and omitted base-equal tiers", () => {
  expect(buildModelHubVideoCost(
    videoModel("seedance-2.0", [["480p", 27], ["720p", 30], ["1080p", 100], ["2160p", 250], ["4k", 250]]).pricing.tiers,
  )).toEqual({
    unit: "second",
    price: 0.05,
    overrides: [
      { when: { resolution: { equals: "480p" } }, price: 0.045 },
      { when: { resolution: { equals: "1080p" } }, price: 0.166667 },
      { when: { resolution: { in: ["4k", "2160p"] } }, price: 0.416667 },
    ],
  });

  expect(buildModelHubVideoCost(
    videoModel("seedance-2.0-mini", [["480p", 15], ["720p", 15], ["1080p", 39], ["2k", 49], ["4k", 69]]).pricing.tiers,
  )).toEqual({
    unit: "second",
    price: 0.025,
    overrides: [
      { when: { resolution: { equals: "1080p" } }, price: 0.065 },
      { when: { resolution: { equals: "2k" } }, price: 0.081667 },
      { when: { resolution: { equals: "4k" } }, price: 0.115 },
    ],
  });

  // Falls back to the first sorted resolution when 720p is absent.
  expect(buildModelHubVideoCost(
    videoModel("kling-4.5-preview", [["1080p", 80], ["480p", 28]]).pricing.tiers,
  )).toEqual({
    unit: "second",
    price: 0.046667,
    overrides: [
      { when: { resolution: { equals: "1080p" } }, price: 0.133333 },
    ],
  });

  // Omits overrides completely when all tiers share the base price.
  expect(buildModelHubVideoCost(
    videoModel("flat-video", [["480p", 30], ["720p", 30]]).pricing.tiers,
  )).toEqual({
    unit: "second",
    price: 0.05,
  });
});

test("updates only cost.video.output while preserving hand-authored v2 metadata", () => {
  const existing = {
    schema: 2,
    v2_only: true,
    base_model: "bytedance-seed/seedance-2.0-fast",
    modalities: {
      input: ["text", "image/jpeg", "image/png", "image/webp", "video/mp4"],
      output: ["video/mp4", "audio"],
    },
    limit: {
      image: { max_per_request: 9, max_bytes: 10_485_760 },
    },
    api: {
      videos: { path: "/videos/generations", sdk: { aisdk: "none", opencodeai: "none" } },
    },
    cost: {
      video: {
        output: {
          unit: "second",
          price: 0.041667,
          overrides: [
            { when: { resolution: { equals: "480p" } }, price: 0.035 },
            { when: { resolution: { equals: "1080p" } }, price: 0.081667 },
            { when: { resolution: { equals: "4k" } }, price: 0.148333 },
          ],
        },
      },
      multipliers: [{ when: { service_tier: { equals: "fast" } }, factor: 2 }],
    },
  };

  const updated = buildModelHubVideoModel(
    videoModel("seedance-2.0-fast", [["480p", 21], ["720p", 25], ["1080p", 49], ["2k", 69], ["4k", 89]]),
    existing,
  );

  expect(updated).toEqual({
    ...existing,
    cost: {
      ...existing.cost,
      video: {
        output: {
          unit: "second",
          price: 0.041667,
          overrides: [
            { when: { resolution: { equals: "480p" } }, price: 0.035 },
            { when: { resolution: { equals: "1080p" } }, price: 0.081667 },
            { when: { resolution: { equals: "2k" } }, price: 0.115 },
            { when: { resolution: { equals: "4k" } }, price: 0.148333 },
          ],
        },
      },
    },
  });
});

test("rejects malformed, mismatched, duplicate, unsafe, and truncated pricing payloads", () => {
  const valid = samplePayload();
  expect(parseModelHubModels(valid)).toHaveLength(6);

  const duplicateSlug = samplePayload([
    videoModel("seedance-2.0", [["720p", 30]]),
  ]);
  const duplicateResolution = samplePayload([
    videoModel("seedance-2.6", [["720p", 39], ["720P", 39]]),
  ]);
  const unsafeSlug = samplePayload([
    videoModel("../escape", [["720p", 30]]),
  ]);
  const truncatedVideos = {
    ...valid,
    counts: { total: 4, video: 4 },
    models: valid.models.slice(0, 4),
  };
  const countMismatch = {
    ...valid,
    counts: { total: 99, video: 5 },
  };
  const wrongCurrency = {
    ...valid,
    currency: { international: { currency: "EUR", credits_per_unit: 600 } },
  };

  for (const broken of [
    null,
    {},
    { ...valid, service: "Other" },
    wrongCurrency,
    duplicateSlug,
    duplicateResolution,
    unsafeSlug,
    truncatedVideos,
    countMismatch,
  ]) {
    expect(() => parseModelHubModels(broken)).toThrow();
  }
});

test("fetches the public pricing endpoint without credentials and surfaces HTTP failures clearly", async () => {
  const payload = samplePayload();
  const calls: string[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    expect(init).toBeUndefined();
    calls.push(url);
    return Response.json(payload);
  }) as unknown as typeof fetch;

  const result = await fetchModelHubModels(fetcher);
  expect(calls).toEqual(["https://modelhub.cc/api/pricing"]);
  expect(result.models).toHaveLength(6);

  await expect(
    fetchModelHubModels((async () => new Response("Unavailable", { status: 503, statusText: "Service Unavailable" })) as unknown as typeof fetch),
  ).rejects.toThrow("ModelHub pricing request failed: 503 Service Unavailable");
});

test("runner updates prices, removes retired models, skips uncataloged video models, preserves headers, and is idempotent", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-modelhub-"));
  const modelsDir = path.join(root, "providers", "modelhub", "models");
  const fastFile = path.join(modelsDir, "seedance-2.0-fast.toml");
  const retiredFile = path.join(modelsDir, "seedance-retired.toml");
  const originalFast = `# Hand-authored ModelHub provenance header.
schema = 2
v2_only = true
base_model = "bytedance-seed/seedance-2.0-fast"

[modalities]
input = ["text", "image/jpeg", "image/png", "image/webp", "video/mp4"]
output = ["video/mp4", "audio"]

[limit]
image = { max_per_request = 9, max_bytes = 10_485_760, min_width = 300, min_height = 300, max_width = 6_000, max_height = 6_000 }

[api.videos]
path = "/videos/generations"
sdk = { aisdk = "none", opencodeai = "none" }

[cost.video.output]
unit = "second"
price = 0.041667

[[cost.video.output.overrides]]
when = { resolution = { equals = "480p" } }
price = 0.035

[[cost.video.output.overrides]]
when = { resolution = { equals = "1080p" } }
price = 0.081667

[[cost.video.output.overrides]]
when = { resolution = { equals = "4k" } }
price = 0.148333
`;

  try {
    await Bun.write(
      path.join(root, "models", "bytedance-seed", "seedance-2.0-fast.toml"),
      await canonicalText("bytedance-seed/seedance-2.0-fast"),
    );
    await Bun.write(
      path.join(path.dirname(modelsDir), "provider.toml"),
      `name = "ModelHub"
env = ["MODELHUB_API_KEY"]
npm = "@ai-sdk/openai-compatible"
opencodeai = "none"
api = "https://modelhub.cc/v1"
doc = "https://modelhub.cc/en/models"
`,
    );
    await Bun.write(fastFile, originalFast);
    await Bun.write(retiredFile, originalFast);

    const payload = samplePayload([
      videoModel("seedance-2.6", [["720p", 39], ["1080p", 165], ["4k", 235]]),
    ]);
    const provider = { ...modelhub, modelsDir, fetchModels: async () => payload };

    const dry = await syncProvider(provider, { dryRun: true, openIssues: false });
    expect(dry).toMatchObject({ created: 0, updated: 1, deleted: 1, unchanged: 0 });
    expect(dry.notices.join(" ")).toContain("seedance-2.6");
    expect(dry.notices.join(" ")).not.toContain("gpt-image-2");
    expect(await Bun.file(fastFile).text()).toBe(originalFast);
    expect(await Bun.file(retiredFile).exists()).toBe(true);

    const first = await syncProvider(provider, { openIssues: false });
    expect(first).toMatchObject({ created: 0, updated: 1, deleted: 1, unchanged: 0 });
    expect(await Bun.file(retiredFile).exists()).toBe(false);
    expect(await Bun.file(path.join(modelsDir, "seedance-2.6.toml")).exists()).toBe(false);

    const text = await Bun.file(fastFile).text();
    expect(text).toStartWith("# Hand-authored ModelHub provenance header.");
    const parsed = Bun.TOML.parse(text) as Record<string, any>;
    expect(parsed.base_model).toBe("bytedance-seed/seedance-2.0-fast");
    expect(parsed.api).toEqual({
      videos: { path: "/videos/generations", sdk: { aisdk: "none", opencodeai: "none" } },
    });
    expect(parsed.limit).toEqual({
      image: { max_per_request: 9, max_bytes: 10_485_760, min_width: 300, min_height: 300, max_width: 6_000, max_height: 6_000 },
    });
    expect(parsed.cost.video.output).toEqual({
      unit: "second",
      price: 0.041667,
      overrides: [
        { when: { resolution: { equals: "480p" } }, price: 0.035 },
        { when: { resolution: { equals: "1080p" } }, price: 0.081667 },
        { when: { resolution: { equals: "2k" } }, price: 0.115 },
        { when: { resolution: { equals: "4k" } }, price: 0.148333 },
      ],
    });

    const second = await syncProvider(provider, { openIssues: false });
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 1 });
    expect(await Bun.file(fastFile).text()).toBe(text);

    // Failed fetch leaves existing files untouched.
    await expect(
      syncProvider({ ...provider, fetchModels: async () => ({ broken: true }) }, { openIssues: false }),
    ).rejects.toThrow();
    expect(await Bun.file(fastFile).text()).toBe(text);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
