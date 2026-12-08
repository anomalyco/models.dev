import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { syncProvider } from "../src/sync/index.js";
import { ofox, ROUTING_ALIASES } from "../src/sync/providers/ofox.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const row = (id: string) => ({ id, mode: "chat", pricing: { input: "0.000001", output: "0.000002" } });

test("skips ofox/* routing aliases without filing a missing-model issue", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ofox-sync-test-"));
  roots.push(root);
  const modelsDir = path.join(root, "providers/ofox/models");
  await mkdir(modelsDir, { recursive: true });
  const aliases = [...ROUTING_ALIASES];
  expect(aliases).toEqual([
    "ofox/deepseek-v4-pro",
    "ofox/deepseek-v4.1-flash",
    "ofox/glm-5.3",
    "ofox/kimi-k3",
    "ofox/kimi-k3.1-pro",
  ]);
  for (const id of aliases) {
    expect(ofox.sourceID(row(id))).toBeUndefined();
    expect(ofox.translateModel(row(id), { existing: () => undefined, authored: () => undefined })).toBeUndefined();
  }

  const provider = { ...ofox, modelsDir, fetchModels: async () => ({ data: [...aliases, "ofox/unreviewed"].map(row) }) };
  const result = await syncProvider(provider, { dryRun: true, openIssues: true });
  expect(result).toMatchObject({ created: 0, updated: 0, deleted: 0 });
  const issues = result.notices.filter((notice) => notice.startsWith("Would open GitHub issue"));
  // A new ofox/* ID that isn't a known alias is still reported.
  expect(issues).toEqual([expect.stringContaining("`ofox/unreviewed`")]);
});
