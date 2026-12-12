import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncProvider, syncProviderMatrix } from "../src/sync/index.js";
import { ppio } from "../src/sync/providers/ppio.js";

const id = "zai-org/glm-4.6v";
const row = { id, status: 1 as const, model_type: "chat", endpoints: ["chat/completions"], context_size: 131_072, max_output_tokens: 32_768 };
const reply = (response: Response) => async () => response;

test("the scheduled PPIO sync reads the public chat inventory without credentials", async () => {
  expect(syncProviderMatrix().include).toContainEqual({ provider: "ppio", name: "PPIO" });
  const response = await ppio.fetchModels(async (url, init) => {
    const request = new Request(url, init);
    expect(request.url).toBe("https://api.ppio.com/openai/v1/models");
    expect(request.headers.has("authorization")).toBe(false);
    return Response.json({ data: [
      row, { ...row, id: "pending", status: 3 }, { ...row, id: "retired", status: 4 },
      { ...row, id: "embedding", model_type: "embedding", endpoints: ["embeddings"] },
    ] });
  });
  expect(ppio.parseModels(response)).toEqual([row]);
  await expect(ppio.fetchModels(reply(new Response(null, { status: 503 })))).rejects.toThrow("503");
});

test("invalid inventories cannot trigger updates or removals", () => {
  for (const raw of [
    {}, { data: [] }, { data: [row, { ...row, id: id.toUpperCase() }] },
    { data: [{ ...row, status: 99 }] }, { data: [{ ...row, endpoints: null }] },
    { data: [row, { ...row, id: "bad-limit", max_output_tokens: row.context_size + 1 }] },
  ]) expect(() => ppio.parseModels(raw)).toThrow();
});

test("only a matching unavailable route or a PPIO model-not-found response confirms removal", async () => {
  expect(await ppio.deleteMissing(id, async (url) => {
    expect(url).toBe("https://api.ppio.com/openai/v1/models/zai-org/glm-4.6v");
    return Response.json(row);
  })).toBe(false);
  for (const detail of [{ ...row, status: 4 }, { ...row, endpoints: ["completions"] }]) {
    expect(await ppio.deleteMissing(id, reply(Response.json(detail)))).toBe(true);
  }
  expect(await ppio.deleteMissing(id, reply(Response.json({ reason: "MODEL_NOT_FOUND" }, { status: 404 })))).toBe(true);
  for (const detail of [
    new Response(null, { status: 503 }), Response.json({}, { status: 404 }),
    Response.json({ ...row, id: "wrong-model" }), Response.json({}),
  ]) await expect(ppio.deleteMissing(id, reply(detail))).rejects.toThrow();
});

test("sync preserves curated metadata, inherits matching limits and confirms missing IDs before deletion", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "models-dev-ppio-"));
  const source = path.resolve(import.meta.dir, "../../..");
  const modelFile = `providers/ppio/models/${id}.toml`;
  try {
    for (const file of ["providers/ppio/provider.toml", "models/zhipuai/glm-4.6v.toml", modelFile]) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await copyFile(path.join(source, file), path.join(root, file));
    }
    const filePath = path.join(root, modelFile);
    const file = Bun.file(filePath);
    const before = await file.text();
    const curated = Bun.TOML.parse(before);
    const newModel = { ...row, id: "new-chat" };
    let data: unknown[] = [newModel, { ...row, context_size: 65_536, max_output_tokens: 8192 }];
    let detail = () => Response.json(row);
    const provider = {
      ...ppio,
      modelsDir: path.join(root, "providers/ppio/models"),
      fetchModels: async () => ({ data }),
      deleteMissing: (missing: string) => ppio.deleteMissing(missing, reply(detail())),
    };
    const run = (dryRun = false) => syncProvider(provider, { dir: root, dryRun, openIssues: false });
    expect(await run(true)).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    expect(await file.text()).toBe(before);
    const updated = await run();
    expect(updated.notices.join("\n")).toContain("new-chat");
    expect(Bun.TOML.parse(await file.text())).toEqual({ ...curated, limit: { context: 65_536, output: 8192 } });
    expect((await file.text()).split("schema =")[0]).toBe(before.split("schema =")[0]);
    expect((await run()).status).toBe("unchanged");

    data = [{ ...row, context_size: 65_536, max_output_tokens: undefined }];
    expect((await run()).status).toBe("unchanged");
    data = [row];
    expect((await run()).updated).toBe(1);
    expect(Bun.TOML.parse(await file.text())).toEqual(curated);
    data = [newModel]; // A truncated list must not remove a still-active route.
    expect(await run()).toMatchObject({ created: 0, updated: 0, deleted: 0, unchanged: 1 });
    detail = () => new Response(null, { status: 503 });
    await expect(run()).rejects.toThrow("503");
    expect(existsSync(filePath)).toBe(true);
    detail = () => Response.json({ reason: "MODEL_NOT_FOUND" }, { status: 404 });
    expect((await run(true)).deleted).toBe(1);
    expect(existsSync(filePath)).toBe(true);
    expect((await run()).deleted).toBe(1);
    expect(existsSync(filePath)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
