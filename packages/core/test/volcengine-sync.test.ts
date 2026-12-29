import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { groups, providers, syncProvider, type ExistingModel } from "../src/sync/index.js";
import { fetchVolcengineModels, parseVolcengineModels, volcengine } from "../src/sync/providers/volcengine.js";

const peerID = "doubao-seed-2-1-pro-260915";
const newID = "doubao-seed-2-1-pro-261101";
const unknownID = "new-model-family-261101";
const retiringID = "doubao-seed-2-1-pro-260101";
const stoppedID = "doubao-seed-2-1-pro-260201";

function canonicalText(id: string) {
  return Bun.file(path.join(import.meta.dirname, "..", "..", "..", "models", `${id}.toml`)).text();
}

function modelRow(id: string, note = "", limits = ["1024k", "1024k", "256k"], outputLabel = "最大输出") {
  const outputCell = outputLabel === "最大回答"
    ? `[最大回答(默认 4k)](/docs/text-generation#limit): ${limits[2]}`
    : `${outputLabel}: ${limits[2]}`;
  return `|[${id}](https://ark.volcengine.com/region:cn-beijing/model/detail?Id=test) ${note} |深度思考 |上下文窗口: ${limits[0]} |最大 RPM: 500 | \\
| |文本生成 |最大输入: ${limits[1]} |最大 TPM: 1000000 | \\
| |工具调用 |${outputCell} | | \\
| |结构化输出 |最大思维链: 256k | |`;
}

function modelDocs(rows: string[]) {
  return `# 模型列表
# 文本生成能力
## 推荐模型
|模型 ID (Model ID) |**能力支持** |**长度限制（token）** |限流 | \\
| | | |> 非刚性保障，受平台负载影响 |
|---|---|---|---|
${rows.join("\n")}

# 图片生成能力
|模型 ID (Model ID) |能力 |价格 |
|---|---|---|
|image-model |图片生成 |1 |
`;
}

// Synthetic, reviewed binary limits below exercise k-unit handling independently of current dev data.
const controls = [{ type: "effort" as const, values: ["minimal" as const, "low" as const, "medium" as const, "high" as const] }];
const authored: ExistingModel & { base_model: string } = {
  base_model: "bytedance-seed/seed-2.1-pro",
  reasoning_options: controls,
  interleaved: { field: "reasoning_content" },
  limit: { context: 1_048_576, input: 1_048_576, output: 262_144 },
  cost: { input: 9, output: 30, cache_read: 0.4, tiers: [{ tier: { type: "context", size: 32_000 }, input: 12, output: 40 }] },
};
const existing: ExistingModel = { ...authored, reasoning: true, tool_call: true };
const context = {
  authored: (id: string) => id === peerID ? authored : undefined,
  existing: (id: string) => id === peerID ? existing : undefined,
};

test("Volcengine is registered for scheduled and direct sync runs without creating files", () => {
  expect(providers.volcengine).toBe(volcengine);
  expect(groups.direct).toContain("volcengine");
  expect(volcengine.skipCreates).toBe(true);
  expect(volcengine.deleteMissing).toBe(false);
});

test("parses public text model continuations, capabilities, limits and lifecycle tags", () => {
  const result = parseVolcengineModels({ models: modelDocs([
    modelRow(newID),
    modelRow(peerID, "`即将下线`"),
    modelRow(retiringID, "`即将下线：2027-01-22`"),
    modelRow(stoppedID, "`已停止新购，存量服务可用`"),
    modelRow("private-model", "`白名单`"),
  ]) });
  const limits = { context: "1024k", input: "1024k", output: "256k" };
  expect(result).toEqual([
    { id: newID, tools: true, structured: true, reasoning: true, lifecycle: "active", limits },
    { id: peerID, tools: true, structured: true, reasoning: true, lifecycle: "offline-soon", limits },
    { id: retiringID, tools: true, structured: true, reasoning: true, lifecycle: "offline-soon", offlineDate: "2027-01-22", limits },
    { id: stoppedID, tools: true, structured: true, reasoning: true, lifecycle: "stopped", limits },
  ]);
  // Legacy 最大回答 label remains supported alongside the current 最大输出 label.
  expect(parseVolcengineModels({ models: modelDocs([modelRow(newID, "", ["1024k", "1024k", "384k"], "最大回答")]) })[0]?.limits).toEqual({
    context: "1024k",
    input: "1024k",
    output: "384k",
  });
  // A document-level explanation of allowlisting must not hide public rows.
  expect(parseVolcengineModels({ models: modelDocs([modelRow(newID)]).replace("## 推荐模型", "白名单功能的说明\n## 推荐模型") })).toHaveLength(1);
});

test("rejects malformed inventories before any writes", () => {
  const valid = modelDocs([modelRow(newID)]);
  for (const models of [
    "<html>Unavailable</html>",
    modelDocs([]),
    modelDocs([modelRow(newID), modelRow(newID)]),
    valid.replace("|---|---|---|---|", "|---|---|"),
    valid.replace("| |工具调用 |", "| |工具调用 | broken |"),
    valid.replace(`[${newID}]`, "[../private]"),
    valid.replace("**能力支持**", "renamed-column"),
  ]) expect(() => parseVolcengineModels({ models })).toThrow();
});


test("reports reasoning-label disagreements in both directions without inventing controls", () => {
  const model = parseVolcengineModels({ models: modelDocs([modelRow(peerID)]) })[0]!;
  for (const documented of [true, false]) {
    const local = { ...authored, reasoning: !documented, reasoning_options: documented ? undefined : controls };
    const localContext = { authored: () => local, existing: () => local };
    const translated = volcengine.translateModel({ ...model, reasoning: documented }, localContext)!;
    expect(translated.model.reasoning).toBe(local.reasoning);
    expect(translated.model.reasoning_options).toEqual(local.reasoning_options);
    expect(translated.notices?.join(" ")).toContain(peerID);
    expect(translated.notices?.join(" ")).toContain("reasoning");
    expect(translated.notices?.join(" ")).toContain("manually review");
    const matching = volcengine.translateModel({ ...model, reasoning: local.reasoning }, localContext)!;
    expect(matching.notices?.join(" ")).not.toContain("reasoning");
  }
});


test("fetches only the requested public model-list Markdown without credentials", async () => {
  const models = modelDocs([modelRow(newID)]);
  const calls: string[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    expect(init).toBeUndefined();
    calls.push(url);
    return new Response(models);
  }) as typeof fetch;
  expect(await fetchVolcengineModels(fetcher)).toEqual({ models });
  expect(calls).toEqual(["https://ark.volcengine.com/region:cn-beijing/docs/model-list.md"]);
  await expect(fetchVolcengineModels((async () => new Response("Unavailable", { status: 503 })) as unknown as typeof fetch)).rejects.toThrow("Volcengine docs request failed: 503");
});


test("new IDs are never translated into files; active ones are reported as missing models", () => {
  for (const row of [modelRow(newID), modelRow(unknownID)]) {
    const model = parseVolcengineModels({ models: modelDocs([row]) })[0]!;
    expect(volcengine.translateModel(model, context)).toBeUndefined();
    expect(volcengine.sourceID(model)).toBe(model.id);
    expect(volcengine.skippedNotice([model.id]).join(" ")).toContain(model.id);
  }
  for (const note of ["`即将下线`", "`已停止新购，存量服务可用`"]) {
    const model = parseVolcengineModels({ models: modelDocs([modelRow(retiringID, note)]) })[0]!;
    expect(volcengine.translateModel(model, context)).toBeUndefined();
    expect(volcengine.sourceID(model)).toBeUndefined();
  }
});

test("updates exact limits and positive capabilities while preserving curated fields", () => {
  const model = parseVolcengineModels({ models: modelDocs([modelRow(peerID, "", ["1048576", "1048576", "270000"])]) })[0]!;
  const translated = volcengine.translateModel(model, context)!;
  expect(translated.model).toEqual({ ...authored, structured_output: true, limit: { ...authored.limit, output: 270_000 } });
  const ambiguous = volcengine.translateModel({ ...model, limits: { context: "2048k" } }, context)!;
  expect(ambiguous.model.limit).toEqual(authored.limit);
  expect(ambiguous.notices?.join(" ")).toContain("context=2048k");
  const noLabels = volcengine.translateModel({ ...model, tools: false, structured: false, reasoning: false, limits: {} }, context)!;
  expect(noLabels.model).toEqual(authored);
});

test("only a stopped-now tag deprecates; going-offline-soon is reported and a set status is kept", () => {
  const row = (note: string) => parseVolcengineModels({ models: modelDocs([modelRow(peerID, note)]) })[0]!;
  const stopped = volcengine.translateModel(row("`已停止新购，存量服务可用`"), context)!;
  expect(stopped.model.status).toBe("deprecated");

  const soon = volcengine.translateModel(row("`即将下线`"), context)!;
  expect(soon.model.status).toBeUndefined();
  expect(soon.notices?.join(" ")).toContain("going offline soon, no date in the model list");
  const dated = volcengine.translateModel(row("`即将下线：2027-01-22`"), context)!;
  expect(dated.model.status).toBeUndefined();
  expect(dated.notices?.join(" ")).toContain("on 2027-01-22");

  const deprecated = { ...authored, status: "deprecated" as const };
  const humanSet = { authored: () => deprecated, existing: () => ({ ...existing, status: "deprecated" as const }) };
  for (const note of ["", "`即将下线`"]) {
    const kept = volcengine.translateModel(row(note), humanSet)!;
    expect(kept.model.status).toBe("deprecated");
    expect(kept.notices?.join(" ")).not.toContain("going offline soon");
  }
});

test("unknown limit units never become a numeric prefix", () => {
  for (const display of ["1M", "1 M", "1 MB", "1e6", "1024kB", "1.5M"]) {
    const model = parseVolcengineModels({ models: modelDocs([modelRow(peerID, "", [display, "1024k", "256k"])]) })[0]!;
    const token = display.replace(/\s/g, "");
    expect(model.limits.context).toBe(token);
    const translated = volcengine.translateModel(model, context)!;
    expect(translated.model.limit).toEqual(authored.limit);
    expect(translated.notices?.join(" ")).toContain(`context=${token}`);
  }
});


test("runner preserves curated files, creates nothing, reports new IDs and is idempotent", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-volcengine-"));
  const modelsDir = path.join(root, "providers", "volcengine", "models");
  const filename = path.join(modelsDir, `${peerID}.toml`);
  const stoppedFile = path.join(modelsDir, `${stoppedID}.toml`);
  const absent = path.join(modelsDir, "older-version.toml");
  const original = `# Keep audited provenance and the existing exchange rate.
schema = 2
base_model = "bytedance-seed/seed-2.1-pro"

[capabilities]
reasoning = { supported = true, effort = ["minimal", "low", "medium", "high"] }
cache = { implicit = true, explicit = { ttl = ["5m", "1h"] } }
batch = true
structured_output = true

[limit]
context = 1048576
input = 1048576
output = 262144

[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }

[cost.text.input]
price = 9
cache = { read = 0.4, write = { "5m" = 1, "1h" = 2 } }

[[cost.text.input.overrides]]
when = { context = { gt = 32000 } }
price = 12

[cost.text.output]
price = 30

[[cost.text.output.overrides]]
when = { context = { gt = 32000 } }
price = 40

[[cost.multipliers]]
when = { service_tier = { equals = "fast" } }
factor = 2

[[cost.multipliers]]
when = { batch = { equals = true } }
factor = { text = 0.5 }
`;
  try {
    await Bun.write(path.join(root, "models", "bytedance-seed", "seed-2.1-pro.toml"), await canonicalText("bytedance-seed/seed-2.1-pro"));
    await Bun.write(path.join(path.dirname(modelsDir), "provider.toml"), `name = "Volcengine Ark"
npm = "@ai-sdk/openai-compatible"
api = "https://ark.cn-beijing.volces.com/api/v3"
env = ["ARK_API_KEY"]
doc = "https://ark.volcengine.com/region:cn-beijing/docs/model-list"
`);
    await Bun.write(filename, original);
    await Bun.write(stoppedFile, original);
    await Bun.write(absent, original);
    const provider = { ...volcengine, modelsDir, fetchModels: async () => ({ models: modelDocs([
      modelRow(peerID, "`即将下线`"), modelRow(stoppedID, "`已停止新购，存量服务可用`"), modelRow(newID), modelRow(unknownID), modelRow(retiringID, "`即将下线`"),
    ]) }) };
    const dry = await syncProvider(provider, { dryRun: true, openIssues: true });
    expect(dry).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    expect(dry.notices.join(" ")).toContain(`Would open GitHub issue for missing model \`${newID}\``);
    expect(dry.notices.join(" ")).toContain(`Would open GitHub issue for missing model \`${unknownID}\``);
    expect(dry.notices.join(" ")).not.toContain(`missing model \`${retiringID}\``);
    expect(await Bun.file(stoppedFile).text()).toBe(original);

    const first = await syncProvider(provider, { openIssues: false });
    expect(first).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    expect(first.notices.join(" ")).toContain(`${peerID}: tagged 即将下线`);
    for (const id of [newID, unknownID, retiringID]) expect(await Bun.file(path.join(modelsDir, `${id}.toml`)).exists()).toBe(false);
    expect(await Bun.file(filename).text()).toBe(original);
    expect(await Bun.file(absent).text()).toBe(original);
    const text = await Bun.file(stoppedFile).text();
    const updated = Bun.TOML.parse(text) as Record<string, any>;
    const before = Bun.TOML.parse(original) as Record<string, any>;
    expect(text).toStartWith("# Keep audited provenance and the existing exchange rate.");
    expect(updated.status).toBe("deprecated");
    expect({ ...updated, status: undefined }).toEqual({ ...before, status: undefined });

    const second = await syncProvider(provider, { openIssues: false });
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 3 });
    expect(await Bun.file(stoppedFile).text()).toBe(text);
    await expect(syncProvider({ ...provider, fetchModels: async () => ({ models: "Unavailable" }) }, { openIssues: false })).rejects.toThrow();
    expect(await Bun.file(stoppedFile).text()).toBe(text);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
