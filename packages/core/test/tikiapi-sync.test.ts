import { expect, test } from "bun:test";
import path from "node:path";

import { BASE_MODELS, TikiAPIModel, buildTikiAPIModel, videoCost } from "../src/sync/providers/tikiapi.js";

const ROOT = path.join(import.meta.dir, "..", "..", "..");

const model = (over: Record<string, unknown>) =>
  TikiAPIModel.parse({ id: "seedance-2.6", kind: "video", status: "preview", pricing: [], ...over });

test("the smallest resolution is the base price; the others and reference-video prices are overrides", () => {
  const cost = videoCost(model({
    pricing: [
      { resolution: "1080p", unit: "second", usd: "0.20", with_video_usd: "0.20" },
      { resolution: "720p", unit: "second", usd: "0.066666", with_video_usd: "0.11" },
      { resolution: "4k", unit: "second", usd: "0.30" },
    ],
  }));
  expect(cost).toEqual({
    video: {
      output: {
        unit: "second",
        price: 0.066666,
        overrides: [
          { when: { resolution: { equals: "1080p" } }, price: 0.2 },
          { when: { resolution: { equals: "4k" } }, price: 0.3 },
          { when: { input_video: { equals: true } }, price: 0.11 },
        ],
      },
    },
  });
});

test("a reference-video price at another resolution keeps that resolution", () => {
  const cost = videoCost(model({
    pricing: [
      { resolution: "480p", unit: "second", usd: "0.04" },
      { resolution: "1080p", unit: "second", usd: "0.10", with_video_usd: "0.12" },
    ],
  }));
  expect(cost?.video.output.overrides).toContainEqual({
    when: { resolution: { equals: "1080p" }, input_video: { equals: true } },
    price: 0.12,
  });
});

test("models sold by the clip are skipped", () => {
  expect(videoCost(model({ pricing: [{ resolution: "720p", unit: "item", usd: "2.50" }] }))).toBeUndefined();
  expect(buildTikiAPIModel(model({ id: "seedance-2.6-30s", pricing: [{ resolution: "720p", unit: "item", usd: "2.50" }] }), ROOT))
    .toBeUndefined();
});

test("unmapped, non-video and retired models are skipped", () => {
  const pricing = [{ resolution: "1080p", unit: "second", usd: "0.06" }];
  expect(buildTikiAPIModel(model({ id: "magi-2", pricing }), ROOT)).toBeUndefined();
  expect(buildTikiAPIModel(model({ kind: "image", pricing }), ROOT)).toBeUndefined();
  expect(buildTikiAPIModel(model({ status: "retired", pricing }), ROOT)).toBeUndefined();
});

test("writes a v2 video file on the lab model with the TikiAPI base URL", () => {
  const synced = buildTikiAPIModel(model({ pricing: [{ resolution: "720p", unit: "second", usd: "0.15" }] }), ROOT);
  expect(synced?.v2).toEqual({
    schema: 2,
    v2_only: true,
    base_model: "bytedance-seed/seedance-2.6",
    status: "beta",
    api: { videos: { base_url: "https://api.tikiapi.com/v1" } },
    cost: { video: { output: { unit: "second", price: 0.15 } } },
  });
});

test("a lab model that reasons keeps reasoning without controls", () => {
  const synced = buildTikiAPIModel(
    model({ id: "gemini-omni-1.2-flash", status: "stable", pricing: [{ resolution: "720p", unit: "second", usd: "0.045" }] }),
    ROOT,
  );
  expect(synced?.v2).toMatchObject({ capabilities: { reasoning: { supported: true } } });
  expect(synced?.v2).not.toHaveProperty("status");
});

test("every mapped lab model exists", async () => {
  for (const base of Object.values(BASE_MODELS)) {
    expect(await Bun.file(path.join(ROOT, "models", `${base}.toml`)).exists()).toBe(true);
  }
});
