import { expect, test } from "bun:test";

import { controls } from "../src/sync/providers/cheaperinference-controls.js";

function forBase(base: string, id = base.split("/")[1]!) {
  return controls(base, ".", { id, supports_reasoning: true, features: ["reasoning"] });
}

test("uses the real case of Beam's filename on case-sensitive filesystems", () => {
  const result = forBase("reflection/beam-1.0-501b-a23b", "beam-contributor");
  expect(result?.header).toContain("providers/reflection/models/Beam-1.0-501B-A23B.toml");
  expect(result?.field).toBe("reasoning_content");
  expect(result?.reasoning).toMatchObject({ effort: ["low", "medium", "high", "xhigh", "max"] });
});

test("matches the dated lab instead of borrowing the latest DeepSeek alias", () => {
  const result = forBase("deepseek/deepseek-v4.1-flash-1017", "deepseek-v4.1-flash-1017-fast");
  expect(result?.header).toContain("deepseek-v4.1-flash-1017.toml");
  expect(result?.header).toContain("# Toggle: thinking.type = enabled|disabled");
  expect(result?.reasoning).toMatchObject({ toggle: true, effort: ["low", "high", "max"] });
  expect(result?.field).toBe("reasoning_content");
});

test("borrows exact effort levels from compatible hosts and keeps always-on models fixed", () => {
  expect(forBase("openai/gpt-5")?.reasoning).toMatchObject({ effort: ["minimal", "low", "medium", "high"] });
  expect(forBase("moonshotai/kimi-k2-thinking")?.reasoning).toEqual({ supported: true });
  expect(forBase("deepseek/deepseek-r1")?.reasoning).toEqual({ supported: true });
  expect(forBase("minimax/MiniMax-M3", "minimax-m3-preview")?.reasoning).toEqual({ supported: true });
});

test("uses supported budget paths only", () => {
  const gemini = forBase("google/gemini-2.5-pro");
  expect(gemini?.header).toContain("providerOptions.google.thinkingConfig.thinkingBudget");
  expect(gemini?.reasoning).toMatchObject({ budget: { min: 128, max: 32768 } });
  expect(forBase("nvidia/nemotron-3-super-120b-a12b")?.reasoning).toEqual({
    supported: true, effort: ["none", "low", "medium"],
  });
});

test("explicit negative capability wins and unknown models never get invented controls", () => {
  expect(controls("openai/gpt-5", ".", {
    id: "gpt-5", features: ["reasoning"], reasoning_capability_mode: "manual", supports_reasoning: false,
  })?.reasoning).toEqual({ supported: false });
  expect(forBase("unmatched/gpt-5")).toBeUndefined();
  expect(forBase("openai/../deepseek")).toBeUndefined();
});
