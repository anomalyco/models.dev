import { describe, expect, test } from "bun:test";

import {
  filterCatalogByModelType,
  generateCatalog,
  InvalidModelTypeError,
  MODEL_TYPES,
  parseModelTypes,
  PREBUILT_TYPE_SETS,
  prebuiltTypeSetSuffix,
  typeSetSuffix,
} from "../src/index.js";
import type { ModelMetadata, Provider } from "../src/index.js";
import path from "node:path";

describe("model type filtering", () => {
  test("defaults to untyped models and supports specific types and all", () => {
    expect(parseModelTypes(null)).toBe("default");
    expect(parseModelTypes("")).toBe("default");
    expect(parseModelTypes("decision")).toEqual(["decision"]);
    expect(parseModelTypes("all")).toBe("all");
  });

  test("names a prebuilt file for the combinations clients request, in any order", () => {
    expect(prebuiltTypeSetSuffix(["image", "chat", "decision"])).toBe("-chat-decision-image");
    expect(prebuiltTypeSetSuffix(["image", "chat", "decision", "chat"])).toBe(
      "-chat-decision-image",
    );
    expect(prebuiltTypeSetSuffix([])).toBeUndefined();
    expect(prebuiltTypeSetSuffix(["chat"])).toBeUndefined();
    expect(prebuiltTypeSetSuffix(["chat", "decision"])).toBeUndefined();
    expect(new Set(PREBUILT_TYPE_SETS.map(typeSetSuffix)).size).toBe(PREBUILT_TYPE_SETS.length);
    for (const set of PREBUILT_TYPE_SETS) {
      expect(set.length).toBeGreaterThan(1);
      expect(new Set(set).size).toBe(set.length);
      expect(set.every((type) => MODEL_TYPES.includes(type))).toBe(true);
      expect(prebuiltTypeSetSuffix([...set].reverse())).toBe(typeSetSuffix(set));
    }
  });

  test("rejects unknown types and combining all with a type", () => {
    expect(() => parseModelTypes("unknown")).toThrow(InvalidModelTypeError);
    expect(() => parseModelTypes("all,decision")).toThrow(
      InvalidModelTypeError,
    );
  });

  test("omits decision models by default while keeping other typed models", () => {
    const catalog = fixture();
    const filtered = filterCatalogByModelType(catalog, "default");

    expect(Object.keys(filtered.models)).toEqual(["standard", "image"]);
    expect(Object.keys(filtered.providers.example!.models)).toEqual([
      "standard",
      "image",
    ]);
    expect(filtered.providers.decisionOnly).toBeUndefined();
  });

  test("filters canonical and provider models by requested type", () => {
    const catalog = fixture();
    const filtered = filterCatalogByModelType(catalog, ["decision"]);

    expect(Object.keys(filtered.models)).toEqual(["decision"]);
    expect(Object.keys(filtered.providers.example!.models)).toEqual([
      "decision",
    ]);
    expect(Object.keys(filtered.providers.decisionOnly!.models)).toEqual([
      "decision",
    ]);
    expect(filterCatalogByModelType(catalog, "all")).toEqual(catalog);
  });

  test("Jev, Clef, and Liquid d1 are decision models omitted by default", async () => {
    const root = path.join(import.meta.dir, "..", "..", "..");
    const catalog = await generateCatalog(root);
    const jevModels = Object.values(catalog.providers).flatMap((provider) =>
      Object.values(provider.models).filter((model) =>
        model.id.toLowerCase().includes("jev"),
      ),
    );

    expect(jevModels.length).toBeGreaterThan(0);
    expect(jevModels.every((model) => model.type === "decision")).toBe(true);

    const defaults = filterCatalogByModelType(catalog, "default");
    expect(
      Object.values(defaults.providers).some((provider) =>
        Object.values(provider.models).some((model) => model.type === "decision"),
      ),
    ).toBe(false);
    expect(defaults.models["typesafe/jev-latest"]).toBeUndefined();
    expect(defaults.providers.vivgrid?.models.jev).toBeUndefined();

    const decisions = filterCatalogByModelType(catalog, ["decision"]);
    expect(decisions.models["typesafe/jev-latest"]?.type).toBe("decision");
    expect(decisions.models["liquid/d1"]?.type).toBe("decision");
    for (const id of ["@cf/cloudflare/clef", "@cf/cloudflare/clef-flash"]) {
      expect(catalog.providers["cloudflare-workers-ai"]?.models[id]?.type).toBe("decision");
      expect(defaults.providers["cloudflare-workers-ai"]?.models[id]).toBeUndefined();
      expect(decisions.providers["cloudflare-workers-ai"]?.models[id]?.type).toBe("decision");
    }
    expect(defaults.providers.vercel?.models["typesafe-ai/jev"]).toBeUndefined();
    expect(decisions.providers.vercel?.models["typesafe-ai/jev"]?.type).toBe("decision");
    const typedModels = Object.values(catalog.providers).flatMap((provider) =>
      Object.values(provider.models).filter((model) => model.type === "decision"),
    );
    expect(Object.values(decisions.providers).flatMap((provider) =>
      Object.values(provider.models),
    ).length).toBe(typedModels.length);
  });
});

function fixture() {
  const standard = model("standard-model");
  const image = model("image-model", "image");
  const decision = model("decision-model", "decision");
  return {
    models: { standard, image, decision },
    providers: {
      example: {
        id: "example",
        models: { standard, image, decision },
      } as unknown as Provider,
      decisionOnly: {
        id: "decision-only",
        models: { decision },
      } as unknown as Provider,
    },
  };
}

function model(id: string, type?: ModelMetadata["type"]) {
  return { id, type } as unknown as ModelMetadata;
}
