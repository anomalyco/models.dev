import { describe, expect, test } from "bun:test";

import fixture from "./fixtures/tokenvalley-model-directory.json";
import { CostV2 } from "../src/schema-v2.js";
import {
  parseTokenValleyCatalog,
  priceTokenValleyModel,
  tokenValleyExtraImagePrice,
  type TokenValleySourceModel,
} from "../src/sync/providers/tokenvalley-pricing.js";

// Public /api/model_directory snapshot, 2026-12-17; no authentication data.
const catalog = (): any => structuredClone(fixture);
function source(id: string, raw: unknown = catalog()): TokenValleySourceModel {
  const found = parseTokenValleyCatalog(raw).find((model) => model.model_name === id);
  if (!found) throw new Error(`Missing fixture model ${id}`);
  return found;
}
function expression(id: string, replace: (expression: string) => string) {
  const model = source(id);
  return { ...model, billing_expr: replace(model.billing_expr!) };
}

const TEXT_PRICES = [
  ["claude-fable-5-1", 10, 50, 0.25, { "5m": 12.5, "1h": 20 }],
  ["claude-opus-5-5", 4, 20, 0.2, { "5m": 5, "1h": 8 }],
  ["claude-sonnet-5-5", 2, 10, 0.1, { "5m": 2.5, "1h": 4 }],
  ["deepseek-v4-pro", 0.5808, 1.7424, 0.01936, undefined],
  ["deepseek-v4.1-flash", 0.066, 0.264, 0.00132, undefined],
  ["deepseek-v4.1-flash-1214", 0.066, 0.264, 0.00132, undefined],
  ["glm-5.3", 1.26, 3.96, 0.234, undefined],
  ["glm-5.3-flash", 0.0759, 0.253, 0.01518, undefined],
  ["glm-5.3-flashx", 0.333, 1.125, 0.0675, undefined],
  ["hy4", 0.4587, 1.37555, 0.0231, undefined],
  ["hy4-flash", 0.0385, 0.15455, 0.00165, undefined],
  ["kimi-k3", 2.64, 13.2, 0.264, { "5m": 2.64, "1h": 5.28 }],
] as const;
const WEEKDAY_SURCHARGE_IDS = ["deepseek-v4-pro", "deepseek-v4.1-flash", "deepseek-v4.1-flash-1214"];

describe("TokenValley public prices", () => {
  test("parses every current public model and produces valid v2 costs", () => {
    const models = parseTokenValleyCatalog(fixture);
    expect(models.map((model) => model.model_name).sort()).toEqual(
      [...TEXT_PRICES.map(([id]) => id), "wand-vega-video-1.0-lite"].sort(),
    );
    for (const model of models) expect(CostV2.safeParse(priceTokenValleyModel(model)).success).toBe(true);
  });

  for (const [id, input, output, read, write] of TEXT_PRICES) {
    test(`${id}: exact USD/M rates, including cache TTLs`, () => {
      const cost = priceTokenValleyModel(source(id));
      expect(cost.text).toEqual({
        input: { price: input, cache: { read, ...(write === undefined ? {} : { write }) } },
        output: { price: output },
      });
      if (!WEEKDAY_SURCHARGE_IDS.includes(id)) expect(cost.multipliers).toBeUndefined();
    });
  }

  test("uses the cheapest public channel group, not the auto or default ratio", () => {
    const flash = source("glm-5.3-flash");
    expect(flash.selectedGroup).toBe("ksyun/starflow/GLM-5.3-Flash");
    expect(flash.groupRatio).toBe(0.506);
    const raw = catalog();
    raw.group_ratio["ksyun/starflow/GLM-5.3-Flash"] = 1;
    const switched = source("glm-5.3-flash", raw);
    expect(switched.selectedGroup).toBe("default");
    expect(priceTokenValleyModel(switched).text).toEqual({
      input: { price: 0.135, cache: { read: 0.027 } }, output: { price: 0.45 },
    });
  });

  test("does not select a cheap group outside the model's channels or public visibility", () => {
    const raw = catalog();
    const model = raw.data.models.find((model: any) => model.model_name === "glm-5.3-flash");
    raw.group_ratio["fake-cheap"] = 0;
    raw.usable_group["fake-cheap"] = "";
    model.enable_groups.push("fake-cheap");
    expect(source("glm-5.3-flash", raw).groupRatio).toBe(0.506);
    delete raw.usable_group["ksyun/starflow/GLM-5.3-Flash"];
    expect(source("glm-5.3-flash", raw).selectedGroup).toBe("default");
  });

  test("breaks equal group prices deterministically by name", () => {
    const raw = catalog();
    raw.group_ratio["ksyun/starflow/GLM-5.3-Flash"] = 0.9;
    for (const channel of raw.data.channels) channel.groups.reverse();
    raw.data.models.find((model: any) => model.model_name === "glm-5.3-flash").channel_ids.reverse();
    expect(source("glm-5.3-flash", raw).selectedGroup).toBe("default");
  });

  test("updates changed expression prices and ratios without binary decimal noise", () => {
    const model = expression("glm-5.3", (expr) => expr.replace("p * 1.4", "p * 1.7"));
    model.groupRatio = 0.3;
    expect(priceTokenValleyModel(model).text).toEqual({
      input: { price: 0.51, cache: { read: 0.078 } }, output: { price: 1.32 },
    });
    expect(JSON.stringify(priceTokenValleyModel(source("hy4")))).not.toContain("000000000");
  });

  test("supports zero/free rates without confusing missing prices with zero", () => {
    const model = source("claude-fable-5-1");
    // Exercise the legacy ratio-only format now that Fable has a billing expression.
    delete model.billing_mode;
    delete model.billing_expr;
    delete model.ordinary_pricing;
    model.groupRatio = 0;
    expect(priceTokenValleyModel(model).text).toEqual({
      input: { price: 0, cache: { read: 0, write: 0 } }, output: { price: 0 },
    });
    delete model.cache_ratio;
    delete model.create_cache_ratio;
    expect(priceTokenValleyModel(model).text!.input!.cache).toBeUndefined();
    delete model.completion_ratio;
    expect(() => priceTokenValleyModel(model)).toThrow("Missing legacy");
  });

  test("does not use stale legacy ratios for expression-priced models", () => {
    const model = source("claude-opus-5-5");
    model.model_ratio = 1234;
    model.completion_ratio = 9876;
    expect(priceTokenValleyModel(model).text!.output!.price).toBe(20);
  });
});

describe("TokenValley weekday prices", () => {
  test.each(WEEKDAY_SURCHARGE_IDS)("%s: doubles text prices only within the two weekday windows", (id) => {
    const cost = priceTokenValleyModel(source(id));
    expect(cost.multipliers).toEqual([{
      when: {
        utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
        any: [
          { all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] },
          { all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] },
        ],
      },
      factor: { text: 2 },
    }]);
    expect(JSON.stringify(cost)).not.toContain("holiday");
  });

  const badTimeRules: [string, (expr: string) => string][] = [
    ["unknown timezone", (expr) => expr.replaceAll("Asia/Shanghai", "UTC")],
    ["different weekday range", (expr) => expr.replaceAll('weekday("Asia/Shanghai") < 6', 'weekday("Asia/Shanghai") < 7')],
    ["crosses the UTC day", (expr) => expr.replace('>= 9', '>= 7')],
    ["overlapping windows", (expr) => expr.replace('>= 14', '>= 11')],
    ["different factors", (expr) => expr.replace('? 2 : 1', '? 3 : 1')],
    ["unknown condition", (expr) => expr.replace('weekday("Asia/Shanghai") >= 1', 'holiday("CN") == 0')],
  ];
  for (const [name, transform] of badTimeRules) test(`rejects ${name}`, () => {
    expect(() => priceTokenValleyModel(expression("deepseek-v4.1-flash", transform))).toThrow();
  });
});

describe("TokenValley video pricing", () => {
  test("prices both video directions per second at all five resolutions", () => {
    const model = source("wand-vega-video-1.0-lite");
    const cost = priceTokenValleyModel(model);
    const expected = {
      unit: "second" as const, price: 0.088858,
      overrides: [
        { when: { resolution: { equals: "480P" } }, price: 0.035189 },
        { when: { resolution: { equals: "768P" } }, price: 0.044429 },
        { when: { resolution: { equals: "1080P" } }, price: 0.059213 },
        { when: { resolution: { equals: "2K" } }, price: 0.074074 },
      ],
    };
    expect(cost).toEqual({ video: { input: expected, output: expected } });
    expect(cost.image).toBeUndefined();
    expect(cost.text).toBeUndefined();
    expect(tokenValleyExtraImagePrice(model)).toBe(0.0231);
    expect(tokenValleyExtraImagePrice(source("glm-5.3"))).toBeUndefined();
  });

  test("preserves the expression's 4K else branch for omitted or unknown resolutions", () => {
    const cost = priceTokenValleyModel(source("wand-vega-video-1.0-lite"));
    for (const direction of ["input", "output"] as const) {
      const rates = cost.video![direction]!;
      for (const resolution of [undefined, "unknown", "4K"]) {
        const matching = rates.overrides?.find((override) =>
          (override.when.resolution as { equals?: string } | undefined)?.equals === resolution);
        expect(matching?.price ?? rates.price).toBe(0.088858);
      }
    }
  });

  test("updates resolution and marginal-image prices without charging the free images", () => {
    const model = expression("wand-vega-video-1.0-lite", (expr) => expr
      .replaceAll('u("extra_images") * 0.03', 'u("extra_images") * 0.04')
      .replace('u("seconds") * 0.0457', 'u("seconds") * 0.05'));
    model.groupRatio = 0.8;
    expect(priceTokenValleyModel(model).video!.input!.overrides![0]!.price).toBe(0.03656);
    expect(priceTokenValleyModel(model).video!.output!.overrides![0]!.price).toBe(0.04);
    expect(priceTokenValleyModel(model).image).toBeUndefined();
    expect(tokenValleyExtraImagePrice(model)).toBe(0.032);
  });

  const badVideoRules: [string, (expr: string) => string][] = [
    ["nonzero token charge", (expr) => expr.replace('u("tokens") * 0', 'u("tokens") * 1')],
    ["underflowing nonzero token charge", (expr) => expr.replace('u("tokens") * 0', 'u("tokens") * 1e-999')],
    ["unknown usage term", (expr) => expr.replace('u("input_seconds")', 'u("audio_seconds")')],
    ["different token denominator", (expr) => expr.replace('/ 1000000', '/ 1000')],
    ["mismatched tier label", (expr) => expr.replace('tier("480P"', 'tier("360P"')],
    ["different resolution condition", (expr) => expr.replace('== "480P"', '== "360P"')],
    ["tier-specific image surcharge", (expr) => expr.replace('u("extra_images") * 0.03', 'u("extra_images") * 0.05')],
  ];
  for (const [name, transform] of badVideoRules) test(`rejects ${name}`, () => {
    expect(() => priceTokenValleyModel(expression("wand-vega-video-1.0-lite", transform))).toThrow();
  });

  test("rejects changed free-image allowance or usage units for manual review", () => {
    const allowance = source("wand-vega-video-1.0-lite");
    (allowance.billing_usage_schema!.extra_images as any).description.en = "Images beyond the first 10 free images";
    expect(() => priceTokenValleyModel(allowance)).toThrow();
    const units = source("wand-vega-video-1.0-lite");
    (units.billing_usage_schema!.seconds as any).unit = "minute";
    expect(() => priceTokenValleyModel(units)).toThrow();
  });
});

describe("TokenValley fails closed on unrecognized prices", () => {
  for (const expr of [
    'tier("base", p * 1 + c * 2 + unknown * 3)',
    'tier("base", p * 1 + c * 2) + 42',
    'tier("base", p * 1 + c * 2) * 0.5',
    'tier("base", p * 1 + c * 2); globalThis.compromised = true',
    'tier("base", p * 1 + c * 2 + p * 5)',
    'tier("base", p * 1)',
    'tier("base", p * -1 + c * 2)',
    'tier("base", p * 1e999 + c * 2)',
    'tier("base", p * 1e-999 + c * 2)',
    'tier("base", p * 1 + c * 2) garbage',
    'tier("base", p * 1 + c * 2',
    'v2:tier("base", p * 1 + c * 2)',
  ]) test(`rejects ${expr}`, () => {
    expect(() => priceTokenValleyModel({ ...source("glm-5.3"), billing_expr: expr })).toThrow();
  });

  test("accepts optional v1 prefix, harmless whitespace and decimal exponents", () => {
    const model = { ...source("glm-5.3"), groupRatio: 0.5,
      billing_expr: ' v1:tier("base", p * 1e-1 + c * .2 + cr * 0.001) ' };
    expect(priceTokenValleyModel(model).text).toEqual({
      input: { price: 0.05, cache: { read: 0.0005 } }, output: { price: 0.1 },
    });
  });

  test("rejects unsupported modes and missing expressions", () => {
    for (const patch of [{ billing_mode: "new-mode" }, { billing_expr: "" }, { quota_type: 1 }, { category: "audio" }]) {
      expect(() => priceTokenValleyModel({ ...source("glm-5.3"), ...patch })).toThrow();
    }
  });

  test("rejects oversized expressions without executing them", () => {
    expect(() => priceTokenValleyModel({ ...source("glm-5.3"), billing_expr: " ".repeat(20_000) + "1" })).toThrow();
  });
});

describe("TokenValley validates the whole catalog before writes", () => {
  const malformed: [string, (raw: any) => void][] = [
    ["unsuccessful response", (raw) => { raw.success = false; }],
    ["empty models", (raw) => { raw.data.models = []; }],
    ["empty channels", (raw) => { raw.data.channels = []; }],
    ["duplicate model", (raw) => { raw.data.models.push(structuredClone(raw.data.models[0])); }],
    ["case-fold duplicate model", (raw) => { raw.data.models.push({ ...raw.data.models[0], model_name: raw.data.models[0].model_name.toUpperCase() }); }],
    ["duplicate channel", (raw) => { raw.data.channels.push(structuredClone(raw.data.channels[0])); }],
    ["missing channel", (raw) => { raw.data.models[0].channel_ids = [9999]; }],
    ["duplicate enabled group", (raw) => { raw.data.models[0].enable_groups.push(raw.data.models[0].enable_groups[0]); }],
    ["missing public groups", (raw) => { raw.usable_group = {}; }],
    ["missing group prices", (raw) => { raw.group_ratio = {}; }],
    ["missing cheapest eligible group price", (raw) => { delete raw.group_ratio["ksyun/starflow/GLM-5.3-Flash"]; }],
    ["missing another eligible group price", (raw) => { delete raw.group_ratio.default; }],
    ["negative group price", (raw) => { raw.group_ratio.default = -1; }],
    ["nonfinite group price", (raw) => { raw.group_ratio.default = Infinity; }],
    ["NaN model ratio", (raw) => { raw.data.models[0].model_ratio = NaN; }],
    ["negative completion ratio", (raw) => { raw.data.models[0].completion_ratio = -2; }],
    ["foreign top-level currency", (raw) => { raw.currency = "CNY"; }],
    ["foreign model currency", (raw) => { raw.data.models[0].billing_currency = "EUR"; }],
    ["new billing variant semantics", (raw) => { raw.data.models[0].billing_plugin_variants = [{ price: 5 }]; }],
    ["non-ordinary pricing", (raw) => { raw.data.models[0].ordinary_pricing = false; }],
    ["mistyped ordinary pricing flag", (raw) => { raw.data.models[0].ordinary_pricing = "true"; }],
    ["unknown pricing suffix", (raw) => { raw.data.models[0].promotional_pricing = true; }],
    ["unknown catalog pricing rule", (raw) => { raw.custom_pricing_rules = []; }],
    ["new billing unit", (raw) => { raw.data.models[0].pricing_unit = "per_thousand_tokens"; }],
    ["unknown additional discount", (raw) => { raw.discount_ratio = 0.5; }],
  ];
  for (const [name, mutate] of malformed) test(`rejects ${name}`, () => {
    const raw = catalog();
    mutate(raw);
    expect(() => parseTokenValleyCatalog(raw)).toThrow();
  });

  for (const id of ["", " ", "../model", "/absolute", "nested/../model", "C:\\absolute", "nested\\file", "nested//file", "model\nname"]) {
    test(`rejects unsafe model ID ${JSON.stringify(id)}`, () => {
      const raw = catalog();
      raw.data.models[0].model_name = id;
      expect(() => parseTokenValleyCatalog(raw)).toThrow();
    });
  }

  test("validates new model IDs without guessing their billing expression", () => {
    const raw = catalog();
    raw.data.models[0].model_name = "new-model";
    raw.data.models[0].billing_mode = "tiered_expr";
    raw.data.models[0].billing_expr = 'new_billing_function("unknown")';
    const model = source("new-model", raw);
    expect(() => priceTokenValleyModel(model)).toThrow();
  });
});
