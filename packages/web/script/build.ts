#!/usr/bin/env bun

import { RenderedPages, Providers, Models, SearchIndexJson, renderDocument } from "../src/render";
import { buildRssFeed } from "../src/rss";
import {
  buildCatalogIndexV2,
  buildProviderShardsV2,
  filterCatalogByModelType,
  filterProvidersByModelType,
  generateV2,
  MODEL_TYPES,
  optInSets,
  optInSuffix,
  PREBUILT_TYPE_SETS,
  providerView,
  typeSetSuffix,
  type ModelTypeFilter,
} from "@models.dev/core";
import fs from "fs/promises";
import path from "path";

await fs.rm("./dist", { recursive: true, force: true });
await Bun.build({
  entrypoints: ["./index.html"],
  outdir: "dist",
  target: "bun",
  minify: true,
});

for await (const file of new Bun.Glob("./public/*").scan()) {
  await Bun.write(file.replace("./public/", "./dist/"), Bun.file(file));
}

// Copy provider logos to dist/logos/
await fs.mkdir("./dist/logos", { recursive: true });

// First, copy the default logo
const defaultLogoPath = "../../providers/logo.svg";
const defaultLogo = Bun.file(defaultLogoPath);
if (await defaultLogo.exists()) {
  await Bun.write("./dist/logos/default.svg", defaultLogo);
}

// Then copy provider-specific logos
const providersDir = "../../providers";
const entries = await fs.readdir(providersDir, { withFileTypes: true });
for (const entry of entries) {
  if (entry.isDirectory()) {
    const provider = entry.name;
    const logoPath = path.join(providersDir, provider, "logo.svg");
    const logoFile = Bun.file(logoPath);

    if (await logoFile.exists()) {
      await Bun.write(`./dist/logos/${provider}.svg`, logoFile);
    }
  }
}

// Copy lab logos to dist/logos/labs/
await fs.mkdir("./dist/logos/labs", { recursive: true });

const labsDir = "../../labs";
try {
  const labEntries = await fs.readdir(labsDir, { withFileTypes: true });
  for (const entry of labEntries) {
    if (entry.isDirectory()) {
      const lab = entry.name;
      const logoPath = path.join(labsDir, lab, "logo.svg");
      const logoFile = Bun.file(logoPath);

      if (await logoFile.exists()) {
        await Bun.write(`./dist/logos/labs/${lab}.svg`, logoFile);
      }
    }
  }
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
    throw error;
  }
}

const template = await Bun.file("./dist/index.html").text();

for (const [route, rendered] of RenderedPages) {
  const filePath = route === "/"
    ? "./dist/_index.html"
    : path.join("./dist", route, "index.html");

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await Bun.write(filePath, renderDocument(template, rendered));
}

await Bun.write("./dist/search-index.json", SearchIndexJson);

await Bun.write("./dist/_rss.xml", buildRssFeed(Models));

const catalog = { models: Models, providers: Providers };
const variants: Array<[suffix: string, filter: ModelTypeFilter]> = [
  ["", "default"],
  ["-all", "all"],
  ...MODEL_TYPES.map((type) => [`-${type}`, [type]] as const),
];

const providersV2 = await generateV2(providersDir);

for (const [suffix, filter] of variants) {
  const filtered = filterCatalogByModelType(catalog, filter);
  await Bun.write(`./dist/_api${suffix}.json`, JSON.stringify(filtered.providers));
  await Bun.write(`./dist/_models${suffix}.json`, JSON.stringify(filtered.models));
  await Bun.write(`./dist/_catalog${suffix}.json`, JSON.stringify(filtered));
  // v2 returns every model by default.
  for (const included of optInSets()) {
    await Bun.write(
      `./dist/_experimental_v2.0_api${optInSuffix(included)}${suffix}.json`,
      JSON.stringify(
        filterProvidersByModelType(
          providerView(providersV2, included),
          filter === "default" ? "all" : filter,
        ),
      ),
    );
  }
}

// Stopgap prebuilt v2 files for the multi-type queries opencode clients send.
for (const types of PREBUILT_TYPE_SETS) {
  const filtered = filterProvidersByModelType(providersV2, [...types]);
  for (const included of optInSets()) {
    await Bun.write(
      `./dist/_experimental_v2.0_api${optInSuffix(included)}${typeSetSuffix(types)}.json`,
      JSON.stringify(providerView(filtered, included)),
    );
  }
}

// Per-provider static v2 shards and opt-in-aware manifest files.
const shardsV2 = buildProviderShardsV2(providersV2);
await fs.mkdir("./dist/experimental/v2.0/providers", { recursive: true });
for (const shard of Object.values(shardsV2)) {
  await Bun.write(`./dist/experimental/v2.0/providers/${shard.id}.json`, shard.json);
}
for (const included of optInSets()) {
  await Bun.write(
    `./dist/_experimental_v2.0_index${optInSuffix(included)}.json`,
    JSON.stringify(buildCatalogIndexV2(providerView(shardsV2, included))),
  );
}

await fs.rm("./dist/index.html", { force: true });
