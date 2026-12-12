import {
  filterCatalogByModelType,
  filterModelsByModelType,
  filterProvidersByModelType,
  InvalidModelTypeError,
  MODEL_TYPES,
  parseModelTypes,
  prebuiltTypeSetSuffix,
} from "@models.dev/core/src/filter.js";
import type { ModelTypeValue } from "@models.dev/core/src/filter.js";
import { hitEvent } from "@models.dev/core/src/hit.js";
import { includedOptIn, optInSuffix } from "@models.dev/core/src/provider-view.js";

import features from "../features.json";

export interface Env {
  ASSETS: any;
  PosthogToken: string;
  LakeEndpoint: string;
  LakeToken: string;
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    const ip = request.headers.get("cf-connecting-ip") ?? undefined;
    const country = request.headers.get("cf-ipcountry") ?? undefined;
    const agent = request.headers.get("user-agent") ?? undefined;
    if (agent?.includes("opencode") || agent?.includes("bun")) {
      ctx.waitUntil(
        fetch("https://us.i.posthog.com/i/v0/e/", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            api_key: JSON.parse(env.PosthogToken).value,
            event: "hit",
            distinct_id: ip ?? "unknown",
            properties: {
              $process_person_profile: false,
              user_agent: agent ?? "unknown",
              country: country ?? "unknown",
              path: url.pathname,
            },
          }),
        }),
      );

      ctx.waitUntil(
        sendHit(
          JSON.parse(env.LakeEndpoint).value,
          JSON.parse(env.LakeToken).value,
          JSON.stringify([
            hitEvent(new Date().toISOString(), {
              method: request.method,
              path: url.pathname,
              useragent: agent,
              ip,
              cf_country: country,
            }),
          ]),
        ),
      );
    }

    if (url.pathname === "/model-schema.json") {
      const apiResponse = await catalogResponse(
        url,
        assetRequest(url, request, "GET"),
        env,
        "api",
      );
      if (!apiResponse.ok) return apiResponse;
      const providers = (await apiResponse.json()) as Record<
        string,
        { models: Record<string, unknown> }
      >;

      const modelIds: string[] = [];
      for (const [providerId, provider] of Object.entries(providers)) {
        for (const modelId of Object.keys(provider.models)) {
          modelIds.push(`${providerId}/${modelId}`);
        }
      }

      const schema = {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        $id: "https://models.dev/model-schema.json",
        $defs: {
          Model: {
            type: "string",
            enum: modelIds.sort(),
            description: "AI model identifier in provider/model format",
          },
        },
      };

      const body = request.method === "HEAD" ? null : JSON.stringify(schema, null, 2);
      return new Response(body, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }

    if (url.pathname === "/experimental/v2.0/api.json") {
      return addKilledHeader(
        await catalogResponse(url, request, env, "experimental_v2.0_api"),
      );
    } else if (url.pathname === "/experimental/v2.0/index.json") {
      return v2IndexResponse(url, request, env);
    } else if (url.pathname.startsWith("/experimental/v2.0/providers/")) {
      return v2ProviderResponse(url, request, env);
    } else if (url.pathname === "/api.json") {
      return catalogResponse(url, request, env, "api");
    } else if (url.pathname === "/models.json") {
      return catalogResponse(url, request, env, "models");
    } else if (url.pathname === "/catalog.json") {
      return catalogResponse(url, request, env, "catalog");
    } else if (
      url.pathname === "/" ||
      url.pathname === "/index.html" ||
      url.pathname === "/index"
    ) {
      url.pathname = "/_index";
    } else if (isHtmlRoute(url.pathname)) {
      url.pathname = htmlRouteAssetPath(url.pathname);
    } else if (url.pathname.startsWith("/logos/")) {
      // Check if the specific provider logo exists in static assets
      const logoResponse = await fetchAsset(env.ASSETS, assetRequest(url, request));

      if (logoResponse.status === 404) {
        // Fallback to default logo
        const defaultUrl = new URL(url);
        defaultUrl.pathname = "/logos/default.svg";
        return await fetchAsset(env.ASSETS, assetRequest(defaultUrl, request));
      }

      return logoResponse;
    }

    const response = await fetchAsset(env.ASSETS, assetRequest(url, request));
    if (response.status !== 404) return response;

    return new Response(null, {
      status: 302,
      headers: { Location: "/" },
    });
  },
};

// A remote kill switch for OpenCode client experiments. OpenCode reads this
// header on every experimental catalog fetch and switches off each listed
// feature without a client release. Flipping one is a one-line edit to
// features.json; the committed list is empty, and an empty list omits the header.
export const KILLED_HEADER = "x-opencode-killed";

export function addKilledHeader(
  response: Response,
  keys: readonly string[] = features.killed,
) {
  if (keys.length === 0) return response;
  const headers = new Headers(response.headers);
  headers.set(KILLED_HEADER, keys.join(","));
  // Rebuild the response so the header is present on 304s and on responses the
  // assets binding returns with immutable headers. Cache-Control, ETag and the
  // body are left alone; the header is stored with the response wherever an edge
  // cache keeps it, so a flip reaches clients at the catalog's usual max-age.
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// Assets never need the request body, and reusing it fails once it is consumed.
function assetRequest(url: URL, request: Request, method = request.method) {
  return new Request(url.toString(), { method, headers: request.headers });
}

// How long the assets binding gets to start answering. It normally answers in milliseconds. When a
// region cannot read assets it has held requests for a minute and then answered 500, so give up early
// and tell the client when to come back; clients keep the catalog they already have.
export const ASSET_DEADLINE_MS = 5_000;

// Only the wait for the response to start is bounded: a body already streaming is never cut off.
export async function fetchAsset(
  assets: { fetch(request: Request): Promise<Response> },
  request: Request,
  deadline = ASSET_DEADLINE_MS,
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadline);
  try {
    const response = await assets.fetch(
      new Request(request, { signal: controller.signal }),
    );
    if (response.status < 500) return response;
    await response.body?.cancel();
    return unavailable();
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    return unavailable();
  } finally {
    clearTimeout(timer);
  }
}

function unavailable() {
  return new Response(null, {
    status: 503,
    headers: {
      "Retry-After": "60",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

async function sendHit(endpoint: string, token: string, body: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body,
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined);
    await response?.body?.cancel();
    if (response?.ok) return;
    const retryable =
      !response || response.status === 429 || response.status >= 500;
    if (!retryable || attempt === 2)
      throw new Error(
        `Lake hit delivery failed: ${response?.status ?? "network error"}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
  }
}

function v2IndexResponse(url: URL, request: Request, env: Env) {
  const assetUrl = new URL(url);
  const view = optInSuffix(includedOptIn(url.searchParams));
  assetUrl.pathname = `/_experimental_v2.0_index${view}.json`;
  assetUrl.search = "";
  return fetchAsset(env.ASSETS, assetRequest(assetUrl, request));
}

async function v2ProviderResponse(url: URL, request: Request, env: Env) {
  const assetUrl = new URL(url);
  assetUrl.search = "";
  const response = await fetchAsset(env.ASSETS, assetRequest(assetUrl, request));
  if (response.status !== 404) return response;
  const body =
    request.method === "HEAD" ? null : JSON.stringify({ error: "Provider not found" });
  return new Response(body, {
    status: 404,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

type CatalogEndpoint = "api" | "models" | "catalog" | "experimental_v2.0_api";

async function catalogResponse(
  url: URL,
  request: Request,
  env: Env,
  endpoint: CatalogEndpoint,
) {
  let filter;
  try {
    filter = parseModelTypes(url.searchParams.getAll("type").join(","));
  } catch (error) {
    if (!(error instanceof InvalidModelTypeError)) throw error;
    return Response.json(
      {
        error: error.message,
        allowed: [...MODEL_TYPES, "all"],
      },
      {
        status: 400,
        headers: { "Access-Control-Allow-Origin": "*" },
      },
    );
  }

  const assetUrl = new URL(url);
  const suffix = filter === "default"
    ? ""
    : filter === "all"
      ? "-all"
      : filter.length === 1
        ? `-${filter[0]}`
        : endpoint === "experimental_v2.0_api"
          ? prebuiltTypeSetSuffix(filter)
          : undefined;
  const view = endpoint === "experimental_v2.0_api"
    ? optInSuffix(includedOptIn(url.searchParams))
    : "";
  assetUrl.pathname = `/_${endpoint}${view}${suffix ?? "-all"}.json`;
  assetUrl.search = "";
  // A filtered body depends only on the full file and the types, so its ETag is
  // the file's ETag plus the types, and revalidation is passed to the file.
  const tag = suffix === undefined ? `;type=${[...filter].sort().join(",")}` : "";
  // A filtered HEAD response needs the full file to build its headers.
  const head = request.method === "HEAD";
  const forwarded = assetRequest(
    assetUrl,
    request,
    head && suffix === undefined ? "GET" : request.method,
  );
  const conditional = request.headers.get("If-None-Match");
  if (tag && conditional) {
    forwarded.headers.set("If-None-Match", conditional.replaceAll(`${tag}"`, '"'));
  }
  const assetResponse = await fetchAsset(env.ASSETS, forwarded);
  if (suffix !== undefined) return assetResponse;
  const etag = assetResponse.headers.get("ETag")?.replace(/"$/, `${tag}"`);
  if (assetResponse.status === 304) {
    const headers = new Headers(assetResponse.headers);
    if (etag) headers.set("ETag", etag);
    return new Response(null, { status: 304, headers });
  }
  if (!assetResponse.ok) return assetResponse;

  const value = await assetResponse.json();
  const filtered = endpoint === "api" || endpoint === "experimental_v2.0_api"
    ? filterProvidersByModelType(
        value as Record<string, CatalogProvider>,
        filter,
      )
    : endpoint === "models"
      ? filterModelsByModelType(
          value as Record<string, CatalogModel>,
          filter,
        )
      : filterCatalogByModelType(
          value as {
            providers: Record<string, CatalogProvider>;
            models: Record<string, CatalogModel>;
          },
          filter,
        );

  const headers = new Headers(assetResponse.headers);
  headers.delete("Content-Length");
  if (etag) headers.set("ETag", etag);
  headers.set("Content-Type", "application/json");
  headers.set("Cache-Control", "public, max-age=3600");
  return new Response(head ? null : JSON.stringify(filtered), { headers });
}

interface CatalogModel {
  type?: ModelTypeValue;
}

interface CatalogProvider {
  models: Record<string, CatalogModel>;
}

function isHtmlRoute(pathname: string) {
  return (
    pathname === "/models" ||
    pathname === "/providers" ||
    pathname === "/labs" ||
    pathname.startsWith("/models/") ||
    pathname.startsWith("/providers/") ||
    pathname.startsWith("/labs/")
  );
}

function htmlRouteAssetPath(pathname: string) {
  const normalized =
    pathname !== "/" && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname;
  return `${normalized}/index.html`;
}
