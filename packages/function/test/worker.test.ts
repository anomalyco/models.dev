import { describe, expect, spyOn, test } from "bun:test";
import { PREBUILT_TYPE_SETS, typeSetSuffix } from "@models.dev/core/src/filter.js";

import worker, { addKilledHeader, fetchAsset, KILLED_HEADER, type Env } from "../src/worker.js";
import features from "../features.json";

const textModel = {
  id: "text-model",
  modalities: { input: ["text"], output: ["text"] },
};
const decisionModel = {
  id: "decision-model",
  type: "decision",
  modalities: { input: ["text"], output: ["text"] },
};
const providers = {
  example: {
    id: "example",
    models: { text: textModel, decision: decisionModel },
  },
};
const models = { text: textModel, decision: decisionModel };
const v2Providers = {
  ...providers,
  "github-copilot": { id: "github-copilot", models: { text: textModel } },
};
const optInProviders = {
  "google-ai-plan": { id: "google-ai-plan", models: { text: textModel } },
  "openai-chatgpt": { id: "openai-chatgpt", models: { text: textModel } },
  "openai-codex": { id: "openai-codex", models: { text: textModel } },
};
const expandedProviders = { ...v2Providers, ...optInProviders };
function withOptIn(ids: readonly string[]) {
  return {
    ...v2Providers,
    ...Object.fromEntries(Object.entries(optInProviders).filter(([id]) => ids.includes(id))),
  };
}

describe("catalog API model type filtering", () => {
  test("omits typed models from api.json by default", async () => {
    const response = await request("/api.json");
    const body = await response.json();

    expect(Object.keys(body.example.models)).toEqual(["text"]);
  });

  test("omits typed models from models.json by default", async () => {
    const response = await request("/models.json");
    const body = await response.json();

    expect(Object.keys(body)).toEqual(["text"]);
  });

  test("omits typed models from catalog.json by default", async () => {
    const response = await request("/catalog.json");
    const body = await response.json();

    expect(Object.keys(body.models)).toEqual(["text"]);
    expect(Object.keys(body.providers.example.models)).toEqual(["text"]);
  });

  test("returns explicitly requested decision models", async () => {
    const response = await request("/catalog.json?type=decision");
    const body = await response.json();

    expect(Object.keys(body.models)).toEqual(["decision"]);
    expect(Object.keys(body.providers.example.models)).toEqual(["decision"]);
  });

  test("combines repeated type parameters", async () => {
    const response = await request("/models.json?type=chat&type=decision");
    const body = await response.json();

    expect(Object.keys(body)).toEqual(["text", "decision"]);
  });

  test("gives filtered responses an ETag that revalidates", async () => {
    const response = await request("/models.json?type=decision,chat");
    const etag = response.headers.get("etag");
    const again = await request("/models.json?type=chat,decision", {
      "user-agent": "test",
      "if-none-match": etag ?? "",
    });

    expect(etag).toBe('W/"all;type=chat,decision"');
    expect(again.status).toBe(304);
    expect(again.headers.get("etag")).toBe(etag);
  });

  test("returns the complete static catalog for all", async () => {
    const response = await request("/models.json?type=all");
    const body = await response.json();

    expect(Object.keys(body)).toEqual(["text", "decision"]);
  });

  test("omits typed models from model-schema.json by default", async () => {
    const response = await request("/model-schema.json");
    const body = await response.json();

    expect(body.$defs.Model.enum).toEqual(["example/text"]);
  });

  test("includes typed models in model-schema.json when requested", async () => {
    const response = await request("/model-schema.json?type=all");
    const body = await response.json();

    expect(body.$defs.Model.enum).toEqual(["example/decision", "example/text"]);
  });

  test("rejects unknown model types", async () => {
    const response = await request("/api.json?type=unknown");

    expect(response.status).toBe(400);
  });

  test("serves experimental v2.0 api.json", async () => {
    const response = await request("/experimental/v2.0/api.json");
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual(v2Providers);
  });

  test("serves one experimental v2.0 type from its prebuilt file", async () => {
    const response = await request("/experimental/v2.0/api.json?type=decision");
    const body = await response.json();

    expect(response.headers.get("etag")).toBe('"v2-decision"');
    expect(Object.keys(body.example.models)).toEqual(["decision"]);
  });

  test("serves the type combinations clients request from their prebuilt files", async () => {
    // In any order, repeated params, HEAD, and for each set of opt-in providers.
    const response = await request("/experimental/v2.0/api.json?type=image,chat,decision");
    const repeated = await request(
      "/experimental/v2.0/api.json?type=image&type=chat&type=decision",
    );
    const included = await request(
      "/experimental/v2.0/api.json?type=chat,decision,image,video,realtime,embedding,transcription&include=openai-codex",
    );
    const head = await request(
      "/experimental/v2.0/api.json?type=image,chat,decision",
      undefined,
      undefined,
      { method: "HEAD" },
    );

    expect(response.headers.get("etag")).toBe('"v2-chat-decision-image"');
    expect(await response.json()).toEqual({ prebuilt: "-chat-decision-image" });
    expect(repeated.headers.get("etag")).toBe('"v2-chat-decision-image"');
    expect(await repeated.json()).toEqual({ prebuilt: "-chat-decision-image" });
    expect(included.headers.get("etag")).toBe(
      '"v2-openai-codex-chat-decision-embedding-image-realtime-transcription-video"',
    );
    expect(head.status).toBe(200);
    expect(head.headers.get("etag")).toBe('"v2-chat-decision-image"');
    expect(await head.text()).toBe("");

    // A client holding the old dynamically-filtered ETag receives the new file, then revalidates.
    const stale = await request("/experimental/v2.0/api.json?type=chat,decision,image", {
      "user-agent": "test",
      "if-none-match": '"v2-all;type=chat,decision,image"',
    });
    expect(stale.status).toBe(200);
    expect(stale.headers.get("etag")).toBe('"v2-chat-decision-image"');

    const again = await request("/experimental/v2.0/api.json?type=chat,decision,image", {
      "user-agent": "test",
      "if-none-match": '"v2-chat-decision-image"',
    });
    expect(again.status).toBe(304);
  });

  test("filters other experimental v2.0 type combinations from the complete file", async () => {
    const response = await request("/experimental/v2.0/api.json?type=chat,decision");
    const body = (await response.json()) as { example: { models: Record<string, unknown> } };

    expect(response.headers.get("etag")).toBe('"v2-all;type=chat,decision"');
    expect(Object.keys(body.example.models)).toEqual(["text", "decision"]);
  });

  test("does not look for prebuilt combinations on the v1 endpoints", async () => {
    const response = await request("/models.json?type=chat,decision,image");

    expect(response.headers.get("etag")).toBe('W/"all;type=chat,decision,image"');
  });
});

describe("experimental feature kill header", () => {
  const endpoint = "/experimental/v2.0/api.json";
  const queries = ["", "?type=chat", "?include=openai-codex"];

  // The Worker reads features.killed at request time; mutate that same array so
  // a test can flip a key without editing the committed file.
  function killFeatures(keys: string[]) {
    const live: string[] = features.killed;
    live.splice(0, live.length, ...keys);
  }

  test("is omitted from 200 and 304 responses when the list is empty", async () => {
    killFeatures([]);
    for (const query of queries) {
      const response = await request(endpoint + query);
      expect(response.status).toBe(200);
      expect(response.headers.has(KILLED_HEADER)).toBe(false);

      const again = await request(endpoint + query, {
        "if-none-match": response.headers.get("etag")!,
      });
      expect(again.status).toBe(304);
      expect(again.headers.has(KILLED_HEADER)).toBe(false);
    }
  });

  test("is present on 200 and 304 responses when a feature is killed", async () => {
    killFeatures(["desktop-go-onboarding"]);
    try {
      for (const query of queries) {
        const response = await request(endpoint + query);
        expect(response.status).toBe(200);
        expect(response.headers.get(KILLED_HEADER)).toBe("desktop-go-onboarding");

        const again = await request(endpoint + query, {
          "if-none-match": response.headers.get("etag")!,
        });
        expect(again.status).toBe(304);
        expect(again.headers.get(KILLED_HEADER)).toBe("desktop-go-onboarding");
        expect(again.headers.get("etag")).toBe(response.headers.get("etag"));
      }

      const head = await request(endpoint, undefined, undefined, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get(KILLED_HEADER)).toBe("desktop-go-onboarding");
    } finally {
      killFeatures([]);
    }
  });

  test("only lists committed feature keys that are safe in the header", async () => {
    const committed = (await Bun.file(
      new URL("../features.json", import.meta.url),
    ).json()) as { killed: string[] };

    expect(Array.isArray(committed.killed)).toBe(true);
    for (const key of committed.killed) expect(key).toMatch(/^[a-z0-9-]+$/);
  });

  test("clears the header on a later 304 when the last key is removed", async () => {
    killFeatures(["desktop-go-onboarding"]);
    try {
      const killed = await request(endpoint);
      const etag = killed.headers.get("etag")!;
      expect(killed.headers.get(KILLED_HEADER)).toBe("desktop-go-onboarding");

      killFeatures([]);
      const cleared = await request(endpoint, { "if-none-match": etag });
      expect(cleared.status).toBe(304);
      expect(cleared.headers.has(KILLED_HEADER)).toBe(false);
    } finally {
      killFeatures([]);
    }
  });

  test("joins keys, keeps body and caching, and treats an empty list as no header", async () => {
    const ok = addKilledHeader(
      new Response("{}", { headers: { "cache-control": "public, max-age=3600" } }),
      ["one", "two"],
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get(KILLED_HEADER)).toBe("one,two");
    expect(ok.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await ok.json()).toEqual({});

    const notModified = addKilledHeader(
      new Response(null, { status: 304, headers: { etag: '"v2-all"' } }),
      ["one", "two"],
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("etag")).toBe('"v2-all"');
    expect(notModified.headers.get(KILLED_HEADER)).toBe("one,two");

    const untouched = new Response("{}");
    expect(addKilledHeader(untouched, [])).toBe(untouched);
  });
});

describe("experimental provider opt-in", () => {
  const endpoint = "/experimental/v2.0/api.json";

  test("requires opt-in even with type=all and leaves existing providers unchanged", async () => {
    for (const query of ["", "?type=all", "?include=unknown", "?include=openai,github-copilot"]) {
      const response = await request(endpoint + query);
      expect(await response.json()).toEqual(v2Providers);
    }
    for (const [query, ids] of [
      ["include=openai-codex", ["openai-codex"]],
      ["include=openai-chatgpt&include=unknown", ["openai-chatgpt"]],
      ["include=openai-codex,openai-chatgpt", ["openai-chatgpt", "openai-codex"]],
      ["include= openai-chatgpt, openai-codex,openai-codex &include=unknown", ["openai-chatgpt", "openai-codex"]],
      ["include=google-ai-plan", ["google-ai-plan"]],
      ["include=openai-codex,google-ai-plan", ["google-ai-plan", "openai-codex"]],
    ] as const) {
      const response = await request(endpoint + "?" + query);
      expect(await response.json()).toEqual(withOptIn(ids));
    }
  });

  test("composes with single, repeated, and comma-separated type filters", async () => {
    for (const query of ["type=chat", "type=chat&type=decision", "type=decision,chat"]) {
      const expanded = await request(endpoint + "?include=openai-codex&" + query);
      expect((await expanded.json())["openai-codex"]).toEqual(expandedProviders["openai-codex"]);
      const defaults = await request(endpoint + "?" + query);
      expect((await defaults.json())["openai-codex"]).toBeUndefined();
    }
    const decision = await request(endpoint + "?include=openai-codex&type=decision");
    expect((await decision.json())["openai-codex"]).toBeUndefined();
    expect((await request(endpoint + "?include=openai-codex&type=invalid")).status).toBe(400);
  });

  test("separates static and composed view validators in both directions", async () => {
    const queries = [
      "",
      "?include=openai-codex",
      "?include=openai-chatgpt",
      "?include=openai-chatgpt,openai-codex",
      "?include=google-ai-plan",
      "?include=google-ai-plan,openai-chatgpt,openai-codex",
      "?type=chat,decision",
      "?include=openai-codex&type=chat,decision",
    ];
    for (const query of queries) {
      const response = await request(endpoint + query);
      const etag = response.headers.get("etag")!;
      const again = await request(endpoint + query, { "if-none-match": etag });
      expect(again.status).toBe(304);
      expect(again.headers.get("etag")).toBe(etag);
      for (const other of queries.filter((value) => value !== query)) {
        expect((await request(endpoint + other, { "if-none-match": etag })).status).toBe(200);
      }
    }
  });

  test("include cannot add the provider to any v1 view, even with type=all", async () => {
    for (const path of ["/api.json", "/models.json", "/catalog.json", "/model-schema.json"]) {
      for (const query of ["", "type=all&"]) {
        const response = await request(path + "?" + query + "include=openai-codex,openai-chatgpt,google-ai-plan");
        const body = await response.text();
        expect(body).toBe(await (await request(path + "?" + query)).text());
        expect(body).not.toContain("openai-codex");
        expect(body).not.toContain("openai-chatgpt");
        expect(body).not.toContain("google-ai-plan");
      }
    }
  });

  test("prebuilt v2 files retain direct static access", async () => {
    const defaults = await request("/_experimental_v2.0_api.json");
    expect(await defaults.json()).toEqual(v2Providers);
    const included = await request("/_experimental_v2.0_api-include-google-ai-plan-openai-chatgpt-openai-codex-all.json");
    expect(await included.json()).toEqual(expandedProviders);
  });
});

describe("experimental v2.0 provider shards and index", () => {
  test("serves index.json with opt-in filtering, HEAD, and separate view ETags", async () => {
    const defaults = await request("/experimental/v2.0/index.json");
    expect(defaults.status).toBe(200);
    expect(await defaults.json()).toEqual(indexFor([]));

    const codex = await request("/experimental/v2.0/index.json?include=openai-codex");
    expect(codex.status).toBe(200);
    expect(await codex.json()).toEqual(indexFor(["openai-codex"]));

    const both = await request("/experimental/v2.0/index.json?include=openai-codex,openai-chatgpt");
    expect(both.status).toBe(200);
    expect(await both.json()).toEqual(indexFor(["openai-chatgpt", "openai-codex"]));

    const google = await request("/experimental/v2.0/index.json?include=google-ai-plan");
    expect(google.status).toBe(200);
    expect(await google.json()).toEqual(indexFor(["google-ai-plan"]));
    expect(google.headers.get("etag")).not.toBe(codex.headers.get("etag"));

    const etag = defaults.headers.get("etag")!;
    const notModified = await request("/experimental/v2.0/index.json", { "if-none-match": etag });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("etag")).toBe(etag);

    const differentView = await request("/experimental/v2.0/index.json?include=openai-codex", {
      "if-none-match": etag,
    });
    expect(differentView.status).toBe(200);

    const head = await request("/experimental/v2.0/index.json?include=openai-codex", undefined, undefined, {
      method: "HEAD",
    });
    expect(head.status).toBe(200);
    expect(head.headers.get("etag")).toBe(codex.headers.get("etag"));
    expect(await head.text()).toBe("");
  });

  test("serves per-provider shard files including dotted IDs, opt-in providers, HEAD, and 304", async () => {
    for (const [id, expected] of [
      ["example", v2Providers.example],
      ["wafer.ai", { id: "wafer.ai", models: { text: textModel } }],
      ["openai-codex", optInProviders["openai-codex"]],
      ["google-ai-plan", optInProviders["google-ai-plan"]],
    ] as const) {
      const response = await request(`/experimental/v2.0/providers/${id}.json`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(expected);

      const etag = response.headers.get("etag")!;
      const revalidated = await request(`/experimental/v2.0/providers/${id}.json?v=1234`, {
        "if-none-match": etag,
      });
      expect(revalidated.status).toBe(304);

      const head = await request(`/experimental/v2.0/providers/${id}.json`, undefined, undefined, {
        method: "HEAD",
      });
      expect(head.status).toBe(200);
      expect(head.headers.get("etag")).toBe(etag);
      expect(await head.text()).toBe("");
    }
  });

  test("returns JSON 404 (not a 302 redirect) for missing provider shards", async () => {
    const get = await request("/experimental/v2.0/providers/nonexistent.json");
    expect(get.status).toBe(404);
    expect(get.headers.get("access-control-allow-origin")).toBe("*");
    expect(await get.json()).toEqual({ error: "Provider not found" });

    const head = await request("/experimental/v2.0/providers/nonexistent.json", undefined, undefined, {
      method: "HEAD",
    });
    expect(head.status).toBe(404);
    expect(head.headers.get("access-control-allow-origin")).toBe("*");
    expect(await head.text()).toBe("");
  });

  test("converts asset 500s on index and provider shard routes into 503 with Retry-After", async () => {
    const failingEnv = {
      PosthogToken: secret("posthog-token"),
      LakeEndpoint: secret("https://stream.example/"),
      LakeToken: secret("lake-token"),
      ASSETS: {
        fetch: async () => new Response("internal", { status: 500 }),
      },
    } as unknown as Env;

    for (const path of ["/experimental/v2.0/index.json", "/experimental/v2.0/providers/example.json"]) {
      const response = await worker.fetch(
        new Request(`https://models.dev${path}`, { headers: { "user-agent": "test" } }),
        failingEnv,
        { waitUntil: () => {} } as unknown as ExecutionContext,
      );
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("60");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });
});

describe("HEAD requests", () => {
  test("answer filtered catalogs with the GET headers and no body", async () => {
    for (const path of [
      "/experimental/v2.0/api.json?type=chat,decision",
      "/models.json?type=chat,decision",
      "/api.json",
      "/model-schema.json",
    ]) {
      const get = await request(path);
      const head = await request(path, undefined, undefined, { method: "HEAD" });

      expect(head.status).toBe(200);
      expect(head.headers.get("etag")).toBe(get.headers.get("etag"));
      expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"));
      expect(await head.text()).toBe("");
    }
  });

  test("keep serving prebuilt catalogs and conditional revalidation", async () => {
    const head = await request("/experimental/v2.0/api.json?type=decision", undefined, undefined, {
      method: "HEAD",
    });
    expect(head.status).toBe(200);
    expect(head.headers.get("etag")).toBe('"v2-decision"');

    const etag = (await request("/models.json?type=chat,decision")).headers.get("etag")!;
    const again = await request(
      "/models.json?type=chat,decision",
      { "user-agent": "test", "if-none-match": etag },
      undefined,
      { method: "HEAD" },
    );
    expect(again.status).toBe(304);
    expect(again.headers.get("etag")).toBe(etag);
  });
});

describe("logos", () => {
  test("fall back to the default logo without forwarding the request body", async () => {
    assetBodies.length = 0;
    for (const init of [{ method: "GET" }, { method: "POST", body: "ignored" }]) {
      const response = await request("/logos/missing.svg", undefined, undefined, init);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("<svg>default</svg>");
    }
    expect(assetBodies).toEqual([]);
  });
});

describe("assets that do not answer", () => {
  const catalog = new Request("https://models.dev/_api.json");

  test("gives up on an asset that has not started answering by the deadline", async () => {
    let aborted = false;
    const assets = {
      fetch: (input: Request) =>
        new Promise<Response>((_, reject) => {
          input.signal.addEventListener("abort", () => {
            aborted = true;
            reject(input.signal.reason);
          });
        }),
    };
    const response = await fetchAsset(assets, catalog, 10);

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(aborted).toBe(true);
  });

  test("does not cut off a body that is still streaming after the deadline", async () => {
    const assets = {
      fetch: async () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode("first,"));
              await new Promise((resolve) => setTimeout(resolve, 40));
              controller.enqueue(new TextEncoder().encode("second"));
              controller.close();
            },
          }),
        ),
    };
    const response = await fetchAsset(assets, catalog, 10);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("first,second");
  });

  test("answers an asset failure with 503 and a time to come back", async () => {
    const assets = { fetch: async () => new Response("internal", { status: 500 }) };
    const response = await fetchAsset(assets, catalog);

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(await response.text()).toBe("");
  });

  test("still throws a failure that is not the deadline", async () => {
    const assets = { fetch: () => Promise.reject(new Error("binding broke")) };

    expect(fetchAsset(assets, catalog)).rejects.toThrow("binding broke");
  });

  test("passes 304 and 404 through", async () => {
    for (const status of [304, 404]) {
      const assets = { fetch: async () => new Response(null, { status }) };
      expect((await fetchAsset(assets, catalog)).status).toBe(status);
    }
  });
});

describe("hit tracking", () => {
  test("retries temporary stream failures with the original event", async () => {
    const bodies: string[] = [];
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("posthog"))
          return new Response(null, { status: 204 });
        bodies.push(String(init?.body));
        return new Response(null, { status: bodies.length === 1 ? 503 : 204 });
      },
    );
    const pending: Promise<unknown>[] = [];
    try {
      await request("/api.json", { "user-agent": "bun/1.3.14" }, (promise) =>
        pending.push(promise),
      );
      await Promise.all(pending);
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toBe(bodies[1]);
    } finally {
      fetch.mockRestore();
    }
  });

  test("reports permanent stream rejections", async () => {
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      async (input: RequestInfo | URL) =>
        new Response(null, {
          status: String(input).includes("posthog") ? 204 : 401,
        }),
    );
    const pending: Promise<unknown>[] = [];
    try {
      await request("/api.json", { "user-agent": "opencode/test" }, (promise) =>
        pending.push(promise),
      );
      const results = await Promise.allSettled(pending);
      expect(
        results.filter((result) => result.status === "rejected"),
      ).toHaveLength(1);
    } finally {
      fetch.mockRestore();
    }
  });

  test("sends opencode hits to the lake event stream", async () => {
    const sent: Request[] = [];
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(new Request(input, init));
        return new Response(null, { status: 204 });
      },
    );
    const pending: Promise<unknown>[] = [];
    try {
      await request(
        "/api.json?type=all",
        {
          "user-agent": "opencode/1.18.34",
          "cf-connecting-ip": "203.0.113.45",
          "cf-ipcountry": "US",
        },
        (promise) => pending.push(promise),
      );
      await Promise.all(pending);
    } finally {
      fetch.mockRestore();
    }

    const lake = sent.find((item) => item.url === "https://stream.example/");
    expect(lake?.method).toBe("POST");
    expect(lake?.headers.get("authorization")).toBe("Bearer lake-token");
    const events = await lake?.json();
    expect(events).toEqual([
      {
        source: "models",
        type: "hit",
        timestamp: expect.any(String),
        payload: {
          method: "GET",
          path: "/api.json",
          useragent: "opencode/1.18.34",
          ip: "203.0.113.45",
          cf_country: "US",
        },
      },
    ]);
  });
});

const assetBodies: string[] = [];

async function request(
  path: string,
  headers: Record<string, string> = { "user-agent": "test" },
  waitUntil: (promise: Promise<unknown>) => void = () => {},
  init: RequestInit = {},
) {
  const env = {
    PosthogToken: secret("posthog-token"),
    LakeEndpoint: secret("https://stream.example/"),
    LakeToken: secret("lake-token"),
    ASSETS: {
      // Like the assets binding: consumes the request body and answers HEAD
      // without one.
      async fetch(input: Request) {
        if (input.body) assetBodies.push(await input.text());
        const response = await asset(input);
        return input.method === "HEAD" ? new Response(null, response) : response;
      },
    },
  } as unknown as Env;

  return worker.fetch(
    new Request(`https://models.dev${path}`, { headers, ...init }),
    env,
    { waitUntil } as unknown as ExecutionContext,
  );
}

const prebuiltSuffixes = new Set(PREBUILT_TYPE_SETS.map(typeSetSuffix));

function indexFor(view: readonly string[]) {
  const source = withOptIn(view);
  return {
    version: 1,
    providers: Object.fromEntries(
      Object.keys(source).map((id) => [
        id,
        { id, name: id, doc: `https://${id}.example`, env: [], hash: "0123456789abcdef", bytes: 42, model_count: 1, types: ["chat"] },
      ]),
    ),
  };
}

const shardProviders = new Map<string, unknown>(Object.entries({
  ...expandedProviders,
  "wafer.ai": { id: "wafer.ai", models: { text: textModel } },
}));

function asset(input: Request) {
  const pathname = new URL(input.url).pathname;
  if (pathname.startsWith("/_experimental_v2.0_index")) {
    const view = Object.keys(optInProviders).filter((id) => pathname.includes(id));
    const etag = `"v2-index${view.map((id) => `-${id}`).join("")}"`;
    const headers = { etag, "Cache-Control": "public, max-age=0, must-revalidate" };
    if (input.headers.get("if-none-match")?.includes(etag)) {
      return new Response(null, { status: 304, headers });
    }
    return Response.json(indexFor(view), { headers });
  }
  if (pathname.startsWith("/experimental/v2.0/providers/")) {
    const rest = pathname.slice("/experimental/v2.0/providers/".length);
    const id = rest.endsWith(".json") ? rest.slice(0, -5) : "";
    if (!id || !shardProviders.has(id)) {
      return new Response(null, { status: 404 });
    }
    const etag = `"v2-provider-${id}"`;
    const headers = { etag, "Cache-Control": "public, max-age=0, must-revalidate" };
    if (input.headers.get("if-none-match")?.includes(etag)) {
      return new Response(null, { status: 304, headers });
    }
    return Response.json(shardProviders.get(id), { headers });
  }
  if (pathname.startsWith("/_experimental_v2.0_api")) {
    const view = Object.keys(optInProviders).filter((id) => pathname.includes(id));
    const type = pathname
      .replace("/_experimental_v2.0_api", "")
      .replace(/-include(-google-ai-plan|-openai-(chatgpt|codex))+/, "")
      .replace(".json", "");
    if (type.lastIndexOf("-") > 0 && !prebuiltSuffixes.has(type)) {
      return new Response(null, { status: 404 });
    }
    const source = withOptIn(view);
    const value = type === "-decision"
      ? { example: { ...providers.example, models: { decision: decisionModel } } }
      : type === "-chat"
        ? Object.fromEntries(Object.entries(source).map(([id, provider]) => [
            id, { ...provider, models: { text: textModel } },
          ]))
        : source;
    const etag = `"v2${view.map((id) => `-${id}`).join("")}${type}"`;
    const headers = { etag, "Cache-Control": "public, max-age=3600" };
    if (input.headers.get("if-none-match")?.includes(etag)) {
      return new Response(null, { status: 304, headers });
    }
    if (prebuiltSuffixes.has(type)) return Response.json({ prebuilt: type }, { headers });
    return Response.json(value, { headers });
  }
  if (pathname === "/_api.json") {
    return Response.json({
      example: { ...providers.example, models: { text: textModel } },
    });
  }
  if (pathname === "/_api-all.json") return Response.json(providers);
  if (pathname === "/_api-decision.json") {
    return Response.json({
      example: {
        ...providers.example,
        models: { decision: decisionModel },
      },
    });
  }
  if (pathname === "/_models.json") {
    return Response.json({ text: textModel });
  }
  if (pathname === "/_models-all.json") {
    if (input.headers.get("if-none-match") === 'W/"all"') {
      return new Response(null, { status: 304, headers: { etag: 'W/"all"' } });
    }
    return Response.json(models, { headers: { etag: 'W/"all"' } });
  }
  if (pathname === "/_models-decision.json") {
    return Response.json({ decision: decisionModel });
  }
  if (pathname === "/_catalog.json") {
    return Response.json({
      providers: {
        example: { ...providers.example, models: { text: textModel } },
      },
      models: { text: textModel },
    });
  }
  if (pathname === "/_catalog-all.json") {
    return Response.json({ providers, models });
  }
  if (pathname === "/_catalog-decision.json") {
    return Response.json({
      providers: {
        example: {
          ...providers.example,
          models: { decision: decisionModel },
        },
      },
      models: { decision: decisionModel },
    });
  }
  if (pathname === "/logos/default.svg") {
    return new Response("<svg>default</svg>", {
      headers: { "Content-Type": "image/svg+xml" },
    });
  }
  return new Response(null, { status: 404 });
}

function secret(value: string) {
  return JSON.stringify({ value });
}
