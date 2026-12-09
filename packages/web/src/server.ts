import Index from "../index.html";
import { getRenderedPage, Models, Providers, SearchIndexJson, renderDocument } from "./render";
import { escapeHtml } from "./shared.js";
import {
  buildCatalogIndexV2,
  buildProviderShardsV2,
  filterCatalogByModelType,
  filterModelsByModelType,
  filterProvidersByModelType,
  generateV2,
  InvalidModelTypeError,
  includedOptIn,
  parseModelTypes,
  providerView,
} from "@models.dev/core";
import path from "path";

const ProvidersV2 = await generateV2(
  path.join(import.meta.dir, "..", "..", "..", "providers"),
);
const ShardsV2 = buildProviderShardsV2(ProvidersV2);
const ShardsV2Map = new Map(Object.entries(ShardsV2));

const RssFeed = buildRssFeed();
const rssResponse = () =>
  new Response(RssFeed, {
    headers: {
      "Content-Type": "application/rss+xml; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });

function buildRssFeed() {
  const items = Object.entries(Models)
    .map(([id, model]) => ({
      id,
      model,
      date: model.last_updated ?? model.release_date,
    }))
    .filter((entry): entry is typeof entry & { date: string } => !!entry.date)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 50);

  const itemXml = items
    .map(({ id, model, date }) => {
      const link = `https://models.dev/models/${id
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`;
      return [
        "  <item>",
        `    <title>${escapeHtml(model.name)}</title>`,
        `    <link>${link}</link>`,
        `    <guid isPermaLink="true">${link}</guid>`,
        `    <pubDate>${new Date(`${date}T00:00:00Z`).toUTCString()}</pubDate>`,
        `    <description>${escapeHtml(model.description ?? "")}</description>`,
        "  </item>",
      ].join("\n");
    })
    .join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    "<channel>",
    "  <title>Models.dev</title>",
    "  <link>https://models.dev</link>",
    "  <description>New and updated AI models in the models.dev catalog.</description>",
    "  <language>en</language>",
    itemXml,
    "</channel>",
    "</rss>",
    "",
  ].join("\n");
}

const assetPort = Number(Bun.env.ASSET_PORT ?? 16000);

Bun.serve({
  port: assetPort,
  routes: {
    "/": Index,
    "/src/*": (req) => {
      const url = new URL(req.url);
      const file = Bun.file(
        path.join(import.meta.dir, "..", url.pathname.slice(1)),
      );
      return new Response(file);
    },
    "/favicon.svg": () =>
      new Response(Bun.file(path.join(import.meta.dir, "..", "public/favicon.svg")), {
        headers: {
          "Content-Type": "image/svg+xml",
        },
      }),
    "/social-share.png": () =>
      new Response(Bun.file(path.join(import.meta.dir, "..", "public/social-share.png")), {
        headers: {
          "Content-Type": "image/png",
        },
      }),
    "/assets/*": (req) => {
      const file = Bun.file(
        path.join(import.meta.dir, new URL(req.url).pathname)
      );
      return new Response(file);
    },
    "/logos/labs/*": async (req) => {
      const url = new URL(req.url);
      const lab = url.pathname.split("/")[3].replace(".svg", "");
      const logoPath = path.join(
        import.meta.dir,
        "..",
        "..",
        "..",
        "labs",
        lab,
        "logo.svg"
      );
      const defaultLogoPath = path.join(
        import.meta.dir,
        "..",
        "..",
        "..",
        "providers",
        "logo.svg"
      );

      let file = Bun.file(logoPath);
      if (!(await file.exists())) {
        file = Bun.file(defaultLogoPath);
      }

      return new Response(file, {
        headers: {
          "Content-Type": "image/svg+xml",
          "Cache-Control": "public, max-age=3600",
        },
      });
    },
    "/logos/*": async (req) => {
      const url = new URL(req.url);
      const provider = url.pathname.split("/")[2].replace(".svg", "");
      const logoPath = path.join(
        import.meta.dir,
        "..",
        "..",
        "..",
        "providers",
        provider,
        "logo.svg"
      );
      const defaultLogoPath = path.join(
        import.meta.dir,
        "..",
        "..",
        "..",
        "providers",
        "logo.svg"
      );

      let file = Bun.file(logoPath);
      if (!(await file.exists())) {
        file = Bun.file(defaultLogoPath);
      }

      return new Response(file, {
        headers: {
          "Content-Type": "image/svg+xml",
          "Cache-Control": "public, max-age=3600",
        },
      });
    },
    "/experimental/v2.0/api.json": (req) =>
      catalogResponse(req, "experimental_v2.0_api"),
    "/experimental/v2.0/index.json": (req) =>
      Response.json(
        buildCatalogIndexV2(providerView(ShardsV2, includedOptIn(new URL(req.url).searchParams))),
        { headers: { "Cache-Control": "public, max-age=3600" } },
      ),
    "/experimental/v2.0/providers/*": (req) => {
      const pathname = new URL(req.url).pathname;
      const prefix = "/experimental/v2.0/providers/";
      const rest = pathname.slice(prefix.length);
      const id = rest.endsWith(".json") ? rest.slice(0, -5) : "";
      const shard = id ? ShardsV2Map.get(id) : undefined;
      if (!shard) {
        return Response.json({ error: "Provider not found" }, { status: 404 });
      }
      return new Response(shard.json, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=3600",
        },
      });
    },
    "/search-index.json": () =>
      new Response(SearchIndexJson, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=3600",
        },
      }),
    "/rss": rssResponse,
    "/rss.xml": rssResponse,
    "/api.json": (req) => catalogResponse(req, "api"),
    "/models.json": (req) => catalogResponse(req, "models"),
    "/catalog.json": (req) => catalogResponse(req, "catalog"),
  },
});

function catalogResponse(
  req: Request,
  endpoint: "api" | "models" | "catalog" | "experimental_v2.0_api",
) {
  let filter;
  try {
    filter = parseModelTypes(new URL(req.url).searchParams.getAll("type").join(","));
  } catch (error) {
    if (!(error instanceof InvalidModelTypeError)) throw error;
    return Response.json({ error: error.message }, { status: 400 });
  }

  const value = endpoint === "experimental_v2.0_api"
    ? filterProvidersByModelType(
        providerView(ProvidersV2, includedOptIn(new URL(req.url).searchParams)),
        filter === "default" ? "all" : filter,
      )
    : endpoint === "api"
      ? filterProvidersByModelType(Providers, filter)
      : endpoint === "models"
        ? filterModelsByModelType(Models, filter)
        : filterCatalogByModelType(
            { models: Models, providers: Providers },
            filter,
          );

  return Response.json(value, {
    headers: {
      "Cache-Control": "public, max-age=3600",
    },
  });
}

const server = Bun.serve({
  development: true,
  hostname: "0.0.0.0",
  port: Number(Bun.env.PORT ?? 3000),
  async fetch(req) {
    // Reject WebSocket upgrade requests
    if (req.headers.get("upgrade") === "websocket") {
      return new Response("WebSocket upgrades not supported", {
        status: 426,
        headers: {
          Upgrade: "Required",
        },
      });
    }

    const url = new URL(req.url);
    const rendered = getRenderedPage(url.pathname);
    if (rendered !== undefined) {
      const shellUrl = new URL(url);
      shellUrl.host = `localhost:${assetPort}`;
      shellUrl.pathname = "/";
      shellUrl.search = "";

      let html = await fetch(shellUrl.toString(), req).then((r) => r.text());
      html = renderDocument(html, rendered);
      return new Response(html, {
        headers: {
          "Content-Type": "text/html",
        },
      });
    }

    url.host = `localhost:${assetPort}`;
    return fetch(url.toString(), req);
  },
});

console.log(`Server running at ${server.hostname}:${server.port}`);
