import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import { type CostFactorV2, HolidayV2, UtcDayV2 } from "../../schema-v2.js";
import { readProviderModel } from "../../translate.js";
import type { SyncProvider } from "../index.js";
import {
  factorBaseModel,
  modelMetadata,
  openrouterDirsForMetadataLab,
  providerDirForMetadataLab,
  resolveModelMetadataBaseModel,
} from "./openrouter.js";

// The public catalog needs no key, and `include` is what turns on the pricing
// and modality blocks this sync depends on.
const API_ENDPOINT = "https://api.aimlapi.com/v1/models?include=pricing,modalities";
// The catalog and docs can retain sunset models. Match both canonical IDs and
// aliases against the host's lifecycle feed before updating or reporting them.
// https://docs.aimlapi.com/api-references/service-endpoints/model-deprecations
const DEPRECATIONS_ENDPOINT = "https://api.aimlapi.com/v1/models/deprecations";

// Per-model request schema. It is the only place the API states which reasoning
// controls a model actually accepts, so reasoning_options is read from here
// rather than assumed.
const DOCS_ENDPOINT = "https://api.aimlapi.com/docs-json";

// AI/ML API serves one id under several endpoint types — a model can be both a
// chat model and, say, an image model. Only the chat surface belongs here.
const CHAT_COMPLETIONS_TYPE = "openai/chat-completions";

// Values this schema accepts for an "effort" reasoning control, in the order a
// reader expects to see them. Anything the API documents outside this set is
// dropped rather than coerced.
const EFFORT_VALUES = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "default"] as const;
type EffortValue = (typeof EFFORT_VALUES)[number];
const EFFORT_RANK = new Map(EFFORT_VALUES.map((value, index) => [value as string, index]));
const isEffortValue = (value: string): value is EffortValue => EFFORT_RANK.has(value);

/**
 * Models whose documented schema and whose live behaviour disagree, with what
 * the endpoint actually served when asked.
 *
 * `/docs-json` describes a request *shape* per fallback hop, and a hop can
 * advertise a control the vendor behind it still refuses. Reading the schema
 * alone therefore over-states these two, and reading only the first hop
 * under-states others — neither direction is safe to publish unchecked.
 *
 * How these were established, because the method is the evidence: each value
 * was sent to production with `max_tokens` high enough to leave room for an
 * answer, and the **error body** was read rather than the status code. A
 * reasoning model given a small budget returns 400 for an accepted value too
 * ("max_tokens or model output limit was reached"), so a status-only probe
 * reports a rejection that never happened. A real refusal says either
 * "Validation failed" or, for gemini, "Reasoning is mandatory for this
 * endpoint and cannot be disabled".
 *
 * Measured 2026-09-09. Re-probe before trusting these after a vendor change:
 * an entry that has become wrong is worse than no entry.
 */
/**
 * Models that accept any string in `reasoning_effort` — `banana` and `zzz9` both
 * return 200 — so the parameter is not honoured and no ladder can be established
 * by probing. The schema still lists one, inherited from the family template.
 *
 * Publishing it would state a control the caller does not have. Emitting nothing
 * says only that we cannot describe it, which is the truth. Re-probe with a
 * deliberately invalid value before adding a ladder back: a 400 means the field
 * became real.
 *
 * Measured 2026-09-09 across all 87 entries that carry reasoning options; these
 * were the only ones that failed the check. Re-probed 2026-09-10: five still
 * accept `banana` with a 200 and stay.
 *
 * `moonshot/kimi-k3` was removed on 2026-09-10. Re-probed, its control answers
 * 200 and a deliberately invalid effort answers 400 — the field is read and
 * enforced, which is the one thing `[]` asserts is not true. Whether the levels
 * ORDER is still unproven: `low` measured 919 and 1618 reasoning tokens and
 * `high` measured 1943, so the spread within `low` is nearly the distance from
 * `low` to `high`, and `max` timed out at the gateway on both attempts. The id
 * therefore goes back to the schema-derived ladder its card declares, which is
 * the host's own statement about itself, rather than to a claim of ours that
 * the measurement does not support in either direction.
 */
/**
 * Catalogue rows that cannot actually be called: `/v1/models` lists them with a
 * name and prices, inference answers 404 "No endpoints found". Publishing one
 * hands a reader a model id that fails on first use.
 *
 * Measured 2026-09-09; the sibling `-fast` and `-pro` aliases all answered 200,
 * so this is one broken row rather than a broken family. Re-check before adding
 * to this list — a row that starts working should come back.
 *
 * The guard sits on the publish path, so the entry is never created or updated.
 * With `deleteMissing` enabled, a published row for one of these ids is
 * removed by sync like any other model the host no longer serves.
 */
const NOT_CALLABLE: ReadonlySet<string> = new Set([
  "anthropic/claude-opus-4.7-fast",
  // Joined it on 2026-09-09: gone from `/v1/models` (785 rows, neither `-fast`
  // id among them) and `/docs-json` answers 404 for it, so there is nothing
  // left to describe. The host's own deprecation record calls both withdrawn.
  "anthropic/claude-opus-4.8-fast",
  // 2026-09-11: answers 404 to every request including the no-effort control —
  // "0 endpoints out of 1 requested are available matching your guardrail
  // restrictions and data policy", an OpenRouter refusal passed straight
  // through. Found while probing its ladder; the ladder is moot.
  "sakana/sakana-namazu",
]);

/**
 * Ladders the endpoint VALIDATES and then does not act on.
 *
 * Kept apart from `EFFORT_NOT_HONOURED` because the evidence is different and
 * the two must not be confused. There, an invalid value returns 200, which
 * proves the field is never read. Here an invalid value is rejected — the
 * field is read, parsed and enforced — and the levels still fail to order.
 *
 * `moonshotai/kimi-k2-thinking`, measured 2026-09-10 on a prompt hard enough
 * to make a difference visible: `low` produced 6723 and 8207 reasoning tokens
 * across repeats, `high` produced 6508. Unset produced 2919 against `low`'s
 * 2799 on a smaller budget. `low` above `high` is not a small delta in the
 * wrong direction, it is the absence of an ordering, and the lab entry for
 * this model publishes `reasoning_options = []` for the same reason: the
 * model always reasons and the caller cannot steer it.
 *
 * Publishing a ladder here would sell a dial that turns nothing.
 */
/**
 * ## Why this file reads `reasoning_effort` and nothing else
 *
 * The review asks repeatedly for `toggle` and `budget_tokens` options, on the
 * grounds that the labs behind these models expose them and a relay should
 * mirror the control family. The premise does not survive a control.
 *
 * Probed on 2026-09-10 against `deepseek-v4-pro`, `qwen-plus`, `kimi-k3` and
 * `glm-5-turbo` on the OpenAI-compatible path, each alongside a no-field
 * control that answered 200:
 *
 *   enable_thinking: false        200
 *   thinking: {type: 'disabled'}  200
 *   thinking_budget: 128          200
 *   banana_toggle: true           200   <- a field that exists nowhere
 *
 * An invented field is accepted exactly like the real ones, so this surface
 * discards unknown top-level keys rather than forwarding them. A 200 on
 * `enable_thinking` is therefore not evidence that a toggle exists; it is
 * evidence that nothing is listening. Publishing `toggle` on that basis would
 * hand callers a control the gateway throws away.
 *
 * `reasoning_effort` is different in kind: an invalid value is REJECTED on the
 * models that read it, which is how this file tells a live control from a
 * swallowed one, and it is why the two categories below are kept apart.
 */
const EFFORT_VALIDATED_BUT_INERT: ReadonlySet<string> = new Set([
  "moonshotai/kimi-k2-thinking",
  // 2026-09-11: an invalid value is rejected, and then `low` spends 2149
  // reasoning tokens to `high`'s 1533 with unset at 1801 between them. The
  // lab publishes toggle only for this id, which the wire agrees with: there
  // is thinking, and nothing the caller sends steers how much.
  "z-ai/glm-4.7-flash",
  // The other toggle-only labs, 2026-09-11, each on two repeats of low/high
  // with the field validated. None orders, and the wire agrees with the lab:
  //   claude-haiku-4.5      188/182 vs 179/185
  //   qwen3.6-max-preview   574/580 vs 552/554   (high below low, both times)
  //   gemma-4-31b-it        reasoning count 1 at every rung
  //   mimo-v2.5-pro         reasoning count 0 at every rung
  //   mimo-v2.5             307/234 vs 104/235
  //   glm-4.5v              614/680 vs 641/643
  //   glm-4.6v              191/116 vs 123/109
  // `claude-sonnet-4.5` is the one with a direction — 184/183 vs 220/210 —
  // but a thirty-token delta on a model the host's own middleware lists as
  // effort-unsupported (`strip-unsupported-effort.ts`) is not evidence
  // enough to contradict a lab that publishes toggle only. Recorded so it can
  // be revisited; it takes `[]` with the rest.
  "anthropic/claude-haiku-4.5",
  "anthropic/claude-sonnet-4.5",
  "alibaba/qwen3.6-max-preview",
  "google/gemma-4-31b-it",
  "xiaomi/mimo-v2.5-pro",
  "xiaomi/mimo-v2.5",
  "z-ai/glm-4.5v",
  "z-ai/glm-4.6v",
]);

const EFFORT_NOT_HONOURED: ReadonlySet<string> = new Set([
  // Re-verified 2026-09-10 by the token-scaling test the review asked for,
  // rather than by status codes alone: `low` measured 3837 and 3841 reasoning
  // tokens, `high` measured 3837 and 3838. Four runs, a spread of four tokens,
  // no movement between the levels at all. Peers publish L/M/H for this id;
  // this host accepts the names and steers nothing.
  "google/gemini-3.1-pro-preview",
  "google/gemma-4-26b-a4b-it",
  "z-ai/glm-5v-turbo",
  "z-ai/glm-5-turbo",
  "alibaba/qwen-plus",
]);

/**
 * Ladders this host was measured to accept AND honour, where that differs from
 * what its schema advertises. `accepted` is not enough on its own: a rung the
 * endpoint takes and then ignores publishes worse advice than one it refuses,
 * because the caller asks for more thinking, is told yes, and is billed for a
 * reply produced with less.
 */
/**
 * `deepseek-chat` and `deepseek-v4-flash` publish identical prices on purpose.
 *
 * The review read the coincidence as a unit-mapping bug and asked for a
 * re-check. It is not one: DeepSeek retired `deepseek-chat` as a model and
 * routes the id to its current Flash build, so the host bills it on the Flash
 * grid: 0.15 in / 0.6 out / 0.003 cached with a 2x weekday peak on both rows
 * (checked 2026-12-18; both carried 0.39 / 1.56 / 0.0078 before).
 *
 * The check was worth running anyway. It turned up the real defect beside the
 * prices: the row still carried V3's name and a 128K context for a model with
 * 1M, which the host has since corrected. Kept here so the next reviewer does
 * not spend the same round on it.
 */

/**
 * The OpenAI pro/codex/5.6 batch, probed 2026-09-10 because the review asked
 * for each id to be intersected with a live accept-and-honour test.
 *
 * An invalid effort is rejected on all nine, so every ladder below is a live
 * control rather than a swallowed field.
 *
 * The rungs the review wanted ADDED are refused here. `xhigh` answers 400 on
 * `gpt-5.2-pro`, `gpt-5.5-pro` and `gpt-5.3-codex`; `max` answers 400 on
 * `gpt-5.6-luna`. Publishing the lab's wider sets would hand callers an error,
 * so the host's narrower enum stands.
 *
 * The rung the review worried was fake is real. `none` measured 0 reasoning
 * tokens on every id that offers it — `gpt-5.3-codex`, `gpt-5.6-luna`, `-sol`,
 * `-terra` and `-terra-pro` — against non-zero at `high` on each. That is the
 * check Sonnet 5 failed, and these pass it.
 *
 * Ordering, on a deliberately light prompt so the batch could finish:
 *
 *   gpt-5.2-codex     low 90    high 192   ordered
 *   gpt-5.1-codex     low 0     high 103   ordered
 *   gpt-5.6-terra     low 9     high 25    ordered
 *   gpt-5.6-terra-pro low 91    high 129   ordered
 *   gpt-5.6-sol       low 0     high 9     ordered, barely
 *   gpt-5.6-luna      low 26    high 27    not separated
 *   gpt-5.5-pro       low 33    high 31    not separated
 *   gpt-5.2-pro       0 at every rung — the model did not reason at all here
 *
 * The last three are left alone rather than trimmed. `gpt-5.2-pro` is the
 * `kwaipilot` case from the Method section: when the control itself produces
 * nothing, the cells say nothing about the ladder. The other two would need a
 * harder prompt than this batch could afford, and a rung the host accepts is
 * not removed on a probe that failed to separate anything.
 */
/**
 * `none` on the Claude ladders, which the review asked to justify or drop.
 *
 * It is a real control, and what it does depends on which link serves the
 * request — so the honest answer is per model rather than per family.
 *
 * `claude-opus-4.7` and `4.8` reach OpenRouter for every rung up to `high`,
 * and only `xhigh`/`max` go to Anthropic natively. On that link `none`
 * measured 0 reasoning tokens against 191 at `low` and 1228 at `high`: an off
 * switch, and the reason `none` stays on those ids.
 *
 * `claude-sonnet-5` has no OpenRouter link, so every rung goes native, and
 * Anthropic has no off switch on its adaptive models — `thinking:
 * {type: 'disabled'}` returns 200 there and is ignored. The host used to drop
 * the field entirely for `none`, which handed the request to Anthropic's
 * default: 6000 output tokens spent thinking and an EMPTY reply. That is fixed
 * upstream and `none` now maps to `low`, the cheapest rung the vendor has, so
 * on this id it means minimum rather than off.
 *
 * Both are worth publishing — a caller sending `none` gets the least thinking
 * available either way — but they are not the same promise, and this is where
 * that is written down.
 */
/**
 * `alibaba/qwen3.8-2.4t-a95b` keeps `high` as its top rung.
 *
 * The review asked for `xhigh` instead, on the peer ladder for this model.
 * Probed twice: `xhigh` answers 400 with `Expected 'low' | 'medium' | 'high'`,
 * so the host does not offer it and publishing it would hand callers an error.
 * `high` at 4000 tokens times out at the gateway rather than returning, so
 * whether the rungs order is still unmeasured — the enum, however, is settled.
 */
const MEASURED_EFFORTS: Readonly<Record<string, readonly string[]>> = {
  // schema offers none+minimal; both refused, `none` explicitly and by name.
  // `max` is kept on evidence the review asked to see recorded here: measured
  // 2131 reasoning tokens at `low`, 3841 at `high` and 6585 at `max` on one
  // prompt, a monotone spread far outside the noise on this family. Peers stop
  // at `high`; this host both accepts `max` and spends visibly more for it.
  "google/gemini-3.7-flash": ["low", "medium", "high", "max"],
  // schema offers none; refused as a validation error
  "google/gemini-3.6-flash": ["minimal", "low", "medium", "high", "max"],
  // The schema offers `xhigh` on both and the endpoint answers 200 for it, so
  // no status-code probe could catch this. Pinned to the direct hop on a prompt
  // hard enough to show the difference, `xhigh` produced 0 reasoning tokens on
  // o1 and 192 on o3-mini, where `high` produced 10176 and 16000 and even `low`
  // produced ~4500. The rung is accepted and dropped. The review asked for
  // exactly this set on both ids and was right; the host has since stopped
  // advertising `xhigh` here, so this entry becomes a no-op rather than an
  // override once that reaches production.
  // `low` measured indistinguishable from `medium` on a prompt hard enough to
  // separate them: low 2230 and 2273 reasoning tokens, medium 2180 and 2420,
  // overlapping ranges across repeats, while `high` sat clearly above at 2984.
  // Two names for one behaviour is worse than one name, so `low` goes. The
  // review asked for this too, on the different ground that the lab omits it;
  // the measurement is what this entry rests on. `xhigh` is not added back —
  // this host's schema stops at `high` and refuses it.
  // Re-probed on a hard prompt at the review's suggestion, because the light
  // one had `gpt-5.2-pro` not reasoning at all. `low` and `medium` come back
  // indistinguishable on both — 1400 against 1311, and 2345 against 2336 —
  // while `high` sits above where it could be measured at all. Same call as
  // `gpt-5.4-pro` below: two names for one behaviour, so the lower goes.
  "openai/gpt-5.2-pro": ["medium", "high"],
  "openai/gpt-5.5-pro": ["medium", "high"],
  "openai/gpt-5.4-pro": ["medium", "high"],
  // `none` dropped 2026-09-10. On this id every rung reaches Anthropic
  // natively, and Anthropic has no off switch on its adaptive models, so the
  // host maps `none` to `low` — the cheapest real rung. Publishing it as
  // `none` tells a caller reading the catalogue that reasoning can be turned
  // off here, which is not what they would get. The sibling opus-4.7/4.8 keep
  // `none` because their lower rungs reach OpenRouter, where it measured 0
  // reasoning tokens against 191 at `low`: there it really is off.
  // `none` dropped 2026-09-10: it is accepted, but nothing shows it turns
  // reasoning off. Two runs returned no `reasoning_tokens` field at all while
  // still producing 1703 and 2000 output tokens, so there is no reading of
  // that as an off switch — and `high` on the same model does report 2000
  // reasoning tokens. A rung whose semantics cannot be shown does not belong
  // in a catalogue other people build against.
  "alibaba/qwen3.8-max": ["low", "medium", "high"],
  "anthropic/claude-sonnet-5": ["low", "medium", "high", "xhigh", "max"],
  // `medium` dropped 2026-09-10, and this is a correction to an earlier call
  // in this file rather than a new measurement. It measured 5563 and then 7204
  // against `high`'s 5662: a spread inside the rung wider than any gap to the
  // rung above. That was recorded as "unsettled, so keep it" — but publishing
  // a rung is a claim too, and `gpt-5.4-pro` above had the identical shape and
  // lost `low` for it. Two rules for one situation is worse than either rule.
  // `none` (0 twice) and `low` (4175 against 5662) stay: those are measured.
  "deepseek/deepseek-v4-pro": ["none", "low", "high"],
  // Same cut on the dated snapshot, measured rather than copied: `medium`
  // exhausted a 4000-token budget on reasoning twice while `high` used 2318.
  // A rung that spends more than the one above it is not a lower rung.
  "deepseek/deepseek-v4-pro-0813": ["none", "low", "high"],
  "openai/o1": ["low", "medium", "high"],
  "openai/o3-mini": ["low", "medium", "high"],
};

/**
 * Models whose reasoning arrives on a side channel rather than in `content`.
 *
 * The review asked whether this gateway returns one, and it does — but the lab
 * entries that declare it are NOT inherited through `base_model`, so the built
 * catalogue showed `interleaved` unset on every aimlapi row while the provider
 * was in fact emitting 20K characters of chain-of-thought in a separate field.
 * A client reading only this provider would render that as the answer.
 *
 * Probed across all 81 ids that carry a reasoning ladder, 2026-09-10, by
 * reading the keys actually present on the response message rather than by
 * family: 14 return `reasoning_content`, 44 return `reasoning_details`
 * alongside `reasoning`.
 *
 * Six ids the review asked about — `deepseek-chat`, the base `gpt-5.6-luna`,
 * `-sol` and `-terra`, `o1` and `o3-mini` — return NO side channel, and that
 * was re-checked under forced reasoning so it could not be the prompt: `o1`
 * spent 2500 reasoning tokens and `gpt-5.6-luna` 1023 with nothing beside
 * `content` on the message. The `-pro` siblings that do declare a field reach
 * OpenRouter, which exposes one; the base ids reach OpenAI natively, which
 * does not. Same family, different link, different wire. `deepseek-chat` is
 * non-thinking by default and produced no reasoning tokens at all.
 *
 * Fifteen more return a bare `reasoning`, and two Gemini Flash ids return
 * `extra_content`. Neither name is in the schema's enum, so those stay unset —
 * recorded here so the gap reads as known rather than missed. Most of that
 * group is the Anthropic line, where the field carries the summarised thinking
 * block.
 */
const INTERLEAVED_FIELD: Readonly<Record<string, "reasoning_content" | "reasoning_details">> = {
  "alibaba/qwen3.5-flash": "reasoning_content",
  "alibaba/qwen3.6-27b": "reasoning_content",
  "alibaba/qwen3.6-35b-a3b": "reasoning_content",
  "alibaba/qwen3.6-max-preview": "reasoning_content",
  "alibaba/qwen3.7-max": "reasoning_content",
  "alibaba/qwen3.8-flash": "reasoning_content",
  "alibaba/qwen3.8-max": "reasoning_content",
  "anthropic/claude-fable-5": "reasoning_content",
  "anthropic/claude-sonnet-5": "reasoning_content",
  "deepseek/deepseek-v4-flash": "reasoning_content",
  "deepseek/deepseek-v4-flash-vision-exp": "reasoning_content",
  "deepseek/deepseek-v4-pro": "reasoning_content",
  "moonshot/kimi-k3": "reasoning_content",
  "z-ai/glm-5.3-flash": "reasoning_content",
  "alibaba/qwen3.8-2.4t-a95b": "reasoning_details",
  "alibaba/qwen3.8-27b": "reasoning_details",
  "arcee-ai/trinity-large-thinking": "reasoning_details",
  "bytedance-seed/seed-2.0-code": "reasoning_details",
  "bytedance-seed/seed-2.0-lite": "reasoning_details",
  "bytedance-seed/seed-2.0-mini": "reasoning_details",
  "deepseek/deepseek-v4-pro-0813": "reasoning_details",
  "google/gemini-3.1-flash-lite-preview": "reasoning_details",
  "google/gemini-3.1-pro-preview-customtools": "reasoning_details",
  "google/gemini-flash-latest": "reasoning_details",
  "inclusionai/ling-3.0-flash-fin": "reasoning_details",
  "meta/muse-glimmer-30b": "reasoning_details",
  "meta/muse-spark-1.1": "reasoning_details",
  "meta/muse-spark-1.2": "reasoning_details",
  "openai/gpt-5": "reasoning_details",
  "openai/gpt-5-mini": "reasoning_details",
  "openai/gpt-5-nano": "reasoning_details",
  "openai/gpt-5-pro": "reasoning_details",
  "openai/gpt-5.1-codex": "reasoning_details",
  "openai/gpt-5.1-codex-max": "reasoning_details",
  "openai/gpt-5.1-codex-mini": "reasoning_details",
  "openai/gpt-5.2-codex": "reasoning_details",
  "openai/gpt-5.2-pro": "reasoning_details",
  "openai/gpt-5.3-codex": "reasoning_details",
  "openai/gpt-5.4-pro": "reasoning_details",
  "openai/gpt-5.5-pro": "reasoning_details",
  "openai/gpt-5.6-luna-pro": "reasoning_details",
  "openai/gpt-5.6-sol-pro": "reasoning_details",
  "openai/gpt-5.6-terra-pro": "reasoning_details",
  "openai/gpt-oss-120b": "reasoning_details",
  "openai/gpt-oss-20b": "reasoning_details",
  "openai/o1-pro": "reasoning_details",
  "openai/o3-pro": "reasoning_details",
  "poolside/laguna-s-2.1": "reasoning_details",
  "poolside/laguna-xs-2.1": "reasoning_details",
  "tencent/hy3": "reasoning_details",
  "tencent/hy4-preview": "reasoning_details",
  "thinkingmachines/inkling": "reasoning_details",
  "thinkingmachines/inkling-small": "reasoning_details",
  "xiaomi/mimo-v2.5": "reasoning_details",
  "xiaomi/mimo-v2.5-pro": "reasoning_details",
  "z-ai/glm-4.5v": "reasoning_details",
  "z-ai/glm-4.6v": "reasoning_details",
  "z-ai/glm-4.7-flash": "reasoning_details",
};

/**
 * Upstream rows this catalogue never publishes, so they are neither created
 * nor routed to the missing-model issue flow:
 *
 * - Dated snapshots (`-YYYY-MM-DD` / `-YYYYMMDD` suffixes) whose undated
 *   canonical model is the catalogue entry. (Dated ids the PR already
 *   publishes, e.g. the `gpt-4o-2024-*` cards, are not listed here.)
 * - Moving `-latest` aliases whose versioned card is published instead.
 * - Duplicate spellings of a model already covered under its canonical
 *   aimlapi id (`gemini-3-7-flash` for `gemini-3.7-flash`, `bytedance/…` for
 *   `bytedance-seed/…`).
 *
 * Explicit ids, not patterns: a pattern would also match published cards.
 * Add new upstream junk here as it appears; one entry suppresses it forever.
 */
const BLACKLISTED: ReadonlySet<string> = new Set([
  "deepseek/deepseek-v4-flash-latest",
  "anthropic/claude-fable-latest",
  "openai/gpt-chat-latest",
  "anthropic/claude-haiku-latest",
  "anthropic/claude-sonnet-latest",
  "google/gemini-pro-latest",
  "moonshotai/kimi-latest",
  "openai/gpt-latest",
  "openai/gpt-mini-latest",
  "openai/gpt-5.5-2026-04-23",
  "anthropic/claude-opus-latest",
  "minimax/m2-7-20260402",
  "openai/gpt-5.4-2026-03-05",
  "alibaba/qwen3.5-plus-20260218",
  "minimax/m2-5-20260218",
  "minimax/m2-5-highspeed-20260218",
  "openai/gpt-5.2-2025-12-11",
  "openai/gpt-5.1-2025-11-13",
  "openai/gpt-5-2025-08-07",
  "openai/gpt-5-mini-2025-08-07",
  "openai/gpt-5-nano-2025-08-07",
  "openai/o3-2025-04-16",
  "openai/o4-mini-2025-04-16",
  "openai/gpt-4.1-2025-04-14",
  "openai/gpt-4.1-mini-2025-04-14",
  "openai/gpt-4.1-nano-2025-04-14",
  "openai/o3-mini-2025-01-31",
  "openai/o1-2024-12-17",
  "openai/gpt-4o-mini-2024-07-18",
  "openai/gpt-4-turbo-2024-04-09",
  "google/gemini-3-7-flash",
  "google/gemini-3-6-flash",
  "bytedance/seed-2-0-lite",
  "bytedance/seed-2-0-mini",
  "google/gemini-3-1-flash-lite-preview",
  // Dated duplicate spellings of canonical cards already published.
  "anthropic/claude-haiku-4-5-20251001",
  "anthropic/claude-sonnet-4-5-20250929",
  "anthropic/claude-opus-4-5-20251101",
  "openai/gpt-3.5-turbo-0125",
]);

const PROVIDERS_DIR = path.join(import.meta.dirname, "..", "..", "..", "..", "..", "providers");

const DOCS_CONCURRENCY = 8;

const PricingUnit = z
  .object({
    name: z.string().nullish(),
    content: z.string().nullish(),
    origin: z.string().nullish(),
    price: z.number().nullish(),
    per: z.number().nullish(),
  })
  .passthrough();

// Scheduled pricing. `units` beside it are the prices in force when the
// catalog was fetched; `defaultUnits` are the regular prices, and each rule
// replaces them while its `when` holds (highest priority first): a weekday time
// window, a holiday calendar, a promotion that ends at `effectiveUntil`, or a
// price change from `effectiveFrom`.
const PricingSchedule = z
  .object({
    timezone: z.string(),
    defaultUnits: z.array(PricingUnit),
    rules: z.array(z.object({
      id: z.string(),
      priority: z.number(),
      when: z.object({
        calendar: z.object({ id: z.string() }).passthrough().nullish(),
        weekdays: z.array(z.string()).nullish(),
        windows: z.array(z.object({ start: z.string(), end: z.string() })).nullish(),
        effectiveUntil: z.string().nullish(),
        effectiveFrom: z.string().nullish(),
      }).passthrough(),
      units: z.array(PricingUnit),
    }).passthrough()),
  })
  .passthrough();

const Info = z
  .object({
    name: z.string().nullish(),
    contextLength: z.number().int().nonnegative().nullish(),
    outputMax: z.number().int().nonnegative().nullish(),
  })
  .passthrough();

export const AimlapiModel = z
  .object({
    id: z.string().min(1),
    type: z.string().nullish(),
    info: Info.nullish(),
    modalities: z
      .object({
        input: z.array(z.string()).nullish(),
        output: z.array(z.string()).nullish(),
      })
      .passthrough()
      .nullish(),
    pricing: z
      .object({
        units: z.array(PricingUnit).nullish(),
        schedule: PricingSchedule.nullish(),
      })
      .passthrough()
      .nullish(),
    /** Attached by fetchModels; not part of the upstream payload. */
    reasoningEffort: z.array(z.string()).nullish(),
    deprecated: z.boolean().optional(),
  })
  .passthrough();

const Deprecation = z.object({
  id: z.string(),
  aliases: z.array(z.string()),
  status: z.enum(["deprecated", "superseded", "withdrawn"]),
  shutdown_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
});

const DeprecationsResponse = z.object({ data: z.array(Deprecation) });

export const AimlapiResponse = z
  .object({
    data: z.array(AimlapiModel).min(1),
    deprecations: z.array(Deprecation).optional(),
  })
  .passthrough();

export type AimlapiModel = z.infer<typeof AimlapiModel>;

type Modality = "text" | "audio" | "image" | "video" | "pdf";

const MODALITIES = new Set<string>(["text", "audio", "image", "video", "pdf"]);

function normalizeModalities(values: readonly string[] | null | undefined): Modality[] {
  const seen = new Set<Modality>();
  for (const value of values ?? []) {
    const normalized = value.toLowerCase();
    if (MODALITIES.has(normalized)) seen.add(normalized as Modality);
  }
  if (seen.size === 0) seen.add("text");
  return [...seen];
}

/**
 * Ids this host also serves on a non-text surface.
 *
 * The catalog lists an id once per endpoint type, and the chat-surface record of
 * an image model claims text output. Measured 2026-09-04:
 * `google/gemini-2.5-flash-image` appears both as `openai/image-generations`
 * with `output: ["image"]` and as `openai/chat-completions` with
 * `output: ["text"]`; the same holds for the `gemini-3-pro-image` and
 * `gemini-3.1-flash-image` families. Judging a record only by its own modalities
 * therefore admits image generators into a chat catalog.
 *
 * An id this host serves as a media model is not a text-only chat model, whatever
 * its chat record claims. Populated from the whole response before any record is
 * judged, because the answer is not in the record itself.
 */
const mediaOutputIDs = new Set<string>();

function indexMediaOutputs(models: readonly AimlapiModel[]): void {
  mediaOutputIDs.clear();
  for (const model of models) {
    const declared = model.modalities?.output ?? [];
    // `normalizeModalities` treats an empty list as text, so an undeclared
    // record must not be read as evidence of anything.
    if (declared.length === 0) continue;
    if (normalizeModalities(declared).some((modality) => modality !== "text")) {
      mediaOutputIDs.add(model.id);
    }
  }
}

/**
 * Ids that are a second spelling of a model already in the catalogue.
 *
 * The host lists a dotted id and a dashed one for the same Anthropic model —
 * `anthropic/claude-opus-4.8` and `anthropic/claude-opus-4-8`, `claude-sonnet-4.6`
 * and `claude-sonnet-4-6` — because the dashed form is an alias its router also
 * answers to. `/v1/models` returns both as full rows, so a sync that trusts the
 * listing publishes the same model twice under two ids.
 *
 * The rule is deliberately narrow, because "looks like an alias" is not enough
 * to delete a row: the dotted twin must be present in the SAME payload and
 * carry the SAME display name. Two genuinely different models that happen to
 * collide on spelling would differ in one of those, and both survive.
 *
 * The dotted form wins because it is what the host's own docs and its
 * `base_model` mapping use; the dashed alias keeps working for callers either
 * way, it just stops being a catalogue entry of its own.
 */
const ALIAS_DUPLICATE_IDS = new Set<string>();

/** `anthropic/claude-opus-4-8` -> `anthropic/claude-opus-4.8`; undefined if not that shape. */
function dottedTwin(id: string): string | undefined {
  const dotted = id.replace(/-(\d+)-(\d+)$/, "-$1.$2");
  return dotted === id ? undefined : dotted;
}

function indexAliasDuplicates(models: readonly AimlapiModel[]): void {
  ALIAS_DUPLICATE_IDS.clear();
  const nameByID = new Map<string, string | undefined>();
  for (const model of models) nameByID.set(model.id, model.info?.name ?? undefined);

  for (const model of models) {
    const twin = dottedTwin(model.id);
    if (twin === undefined || !nameByID.has(twin)) continue;
    if (nameByID.get(twin) !== nameByID.get(model.id)) continue;
    ALIAS_DUPLICATE_IDS.add(model.id);
  }
}

function isChatTextModel(model: AimlapiModel): boolean {
  if (model.type !== CHAT_COMPLETIONS_TYPE) return false;
  // Cross-surface check first: the chat record of a media model does not admit
  // to being one.
  if (mediaOutputIDs.has(model.id)) return false;
  const output = normalizeModalities(model.modalities?.output);
  // A chat model whose output is not purely text is a media model riding the
  // chat protocol, and does not belong in a chat catalog.
  return output.length === 1 && output[0] === "text";
}

/**
 * Lab entry this id is a host for. AI/ML API is an aggregator and authors none
 * of these models, so every entry has to point at the lab file rather than
 * restate it.
 */
/**
 * Ids whose `base_model` is not the lab entry their own name resolves to.
 *
 * `deepseek-chat` is the case this exists for. Confirmed on production
 * 2026-09-10 rather than inferred: three calls to that id each answered
 * `"model": "deepseek-flash"`, the same string `deepseek-v4-flash` returns.
 * DeepSeek retired the model
 * behind that name and routes the id to its current Flash build, so pointing
 * at the chat lab entry inherits the wrong everything: a 128K window for a
 * model with 1M, and `reasoning = false` for one that reasons. The host itself
 * bills the id on the Flash grid and has since corrected its own row's name
 * and limits; this is the same correction on the catalogue side.
 *
 * Its Flash build is V4.1 Flash 1214 now. The host's row reads "DeepSeek Chat
 * (V4.1 Flash)" and says the id follows DeepSeek's current Flash build, and
 * DeepSeek serves its legacy `deepseek-v4-flash` name, which this id answers
 * as, with DeepSeek-V4.1-Flash-1214 (https://api-docs.deepseek.com/, checked
 * 2026-12-18; providers/deepseek/models/deepseek-v4-flash.toml records the
 * same). The row's 2026-09-10 release date is when the id moved to V4.1, not
 * which checkpoint serves it today.
 *
 * `deepseek-v4-flash` is that same route under its own name (it answers
 * `"model": "deepseek-flash"` too), so it is based on 1214 as well, as
 * DeepSeek's own card for the name is.
 */
/**
 * Ids whose host ROW must not override the lab entry it factors onto.
 *
 * Only `deepseek/deepseek-chat`. The host has corrected its row since this
 * began (it now reads "DeepSeek Chat (V4.1 Flash)", 1,048,576 context), but
 * republishing either beside the Flash `base_model` would still contradict
 * it: the lab has folded its Flash ids into V4.1 and lists the window as
 * 1,000,000, and the host's 1,048,576 is a rounding of that same window, not a
 * different one. Name and limits stay suppressed so the alias inherits the
 * lab's figures exactly as `deepseek-v4-flash` does.
 */
const STALE_HOST_ROW: ReadonlySet<string> = new Set([
  "deepseek/deepseek-chat",
]);

/**
 * Ids whose host row's input modalities are published even where they differ
 * from the lab entry.
 *
 * Every other row inherits the lab's modalities: the host's lists are coarser
 * than the labs' (they leave out pdf, audio and video the lab entries carry),
 * so taking them everywhere would narrow most cards for no reason. An id
 * factored onto a different model is the exception, because the lab entry
 * describes a model and not this route. `deepseek-chat` and
 * `deepseek-v4-flash` are text-only here (`modalities.input` ["text"]), while
 * `deepseek/deepseek-v4.1-flash` on the same host takes images. Checked
 * against API_ENDPOINT on 2026-12-18.
 */
const HOST_INPUT_MODALITIES: ReadonlySet<string> = new Set([
  "deepseek/deepseek-chat",
  "deepseek/deepseek-v4-flash",
]);

/**
 * Ids whose host display NAME is stale while the rest of the row is fine.
 *
 * `google/gemini-2.5-flash-lite` still reads "Gemini 2.5 Flash Lite Preview"
 * on the host although the route serves the GA model the lab entry names
 * "Gemini 2.5 Flash-Lite" — a label left over from its preview period, the
 * same mistake corrected for `openai/o1`. The host-side fix is open
 * (aimlapi/aimlapi#6178); until it ships the override is dropped so the lab's
 * name inherits. Limits and everything else still come from the host row.
 *
 * `deepseek/deepseek-v4-flash` still reads "DeepSeek V4 Flash" although
 * DeepSeek serves that name with V4.1 Flash 1214 (see BASE_MODEL_OVERRIDES).
 */
const STALE_HOST_NAME: ReadonlySet<string> = new Set([
  "google/gemini-2.5-flash-lite",
  "deepseek/deepseek-v4-flash",
]);

const BASE_MODEL_OVERRIDES: Readonly<Record<string, string>> = {
  "deepseek/deepseek-chat": "deepseek/deepseek-v4.1-flash-1214",
  "deepseek/deepseek-v4-flash": "deepseek/deepseek-v4.1-flash-1214",
  // Upstream spellings (dashed versions, vendor-org aliases) of models whose
  // lab entry lives under the canonical spelling. The host serves only the
  // spelling on the left, so the card is published under it and factored onto
  // the lab entry on the right.
  "google/gemini-3-8-flash": "google/gemini-3.8-flash",
  "zhipu/glm-5.3": "zhipuai/glm-5.3",
  "bytedance-seed/seed-2-1-turbo": "bytedance-seed/seed-2.1-turbo",
  "x-ai/grok-4-6": "xai/grok-4.6",
  "x-ai/grok-4-5": "xai/grok-4.5",
  "moonshot/kimi-k2-7-code-highspeed": "moonshotai/kimi-k2.7-code-highspeed",
  "alibaba/glm-5.2": "zhipuai/glm-5.2",
  "zhipu/glm-5.2": "zhipuai/glm-5.2",
  "moonshot/kimi-k2-7-code": "moonshotai/kimi-k2.7-code",
  "x-ai/grok-build-0-1": "xai/grok-build-0.1",
  "x-ai/grok-4-3": "xai/grok-4.3",
  "bytedance/seed-2-0-pro": "bytedance-seed/seed-2.0-pro",
  "openai/gpt-5-5": "openai/gpt-5.5",
  "moonshot/kimi-k2-6": "moonshotai/kimi-k2.6",
  "x-ai/grok-4-20-0309-non-reasoning": "xai/grok-4.20-0309-non-reasoning",
  "x-ai/grok-4-20-0309-reasoning": "xai/grok-4.20-0309-reasoning",
  "zhipu/glm-5.1": "zhipuai/glm-5.1",
  "openai/gpt-5-4": "openai/gpt-5.4",
  "zhipu/glm-5": "zhipuai/glm-5",
  "upstage/solar-pro-3": "upstage/solar-pro3",
  "bytedance/seed-1-8": "bytedance-seed/seed-1-8",
  "bytedance-seed/seed-1.6": "bytedance-seed/seed-1-6",
  "bytedance-seed/seed-1.6-flash": "bytedance-seed/seed-1-6-flash",
  "zhipu/glm-4.7": "zhipuai/glm-4.7",
  "openai/gpt-5-2": "openai/gpt-5.2",
  "x-ai/grok-4-1-fast-reasoning": "xai/grok-4.1-fast-reasoning",
  "openai/gpt-5-1": "openai/gpt-5.1",
  "zhipu/glm-4.6": "zhipuai/glm-4.6",
  "zhipu/glm-4.5": "zhipuai/glm-4.5",
  "zhipu/glm-4.5-air": "zhipuai/glm-4.5-air",
  "minimax/m2-her": "minimax/MiniMax-M2-Her",
  "anthropic/claude-sonnet-4": "anthropic/claude-sonnet-4-20250514",
  "ibm-granite/granite-4.2-8b": "ibm/granite-4.2-8b",
  "ibm-granite/granite-4.0-h-micro": "ibm/granite-4-h-micro",
  "meta-llama/Llama-3.3-70B-Instruct-Turbo": "meta/llama-3.3-70b-instruct",
};

/**
 * Ids that are aliases of another host id on the wire, keyed to the id whose
 * measurements they share. `deepseek-chat` answers `"model": "deepseek-flash"`
 * exactly as `deepseek-v4-flash` does, so every probe run against the latter
 * — which rungs are honoured, whether `none` switches reasoning off, which
 * field carries the chain of thought — holds for the alias, and the two cards
 * must resolve identically rather than the alias falling through to the
 * unmeasured default. Only the measurement tables read through this map; the
 * host row itself (name, limits, allowlists) stays keyed by the alias's own id.
 */
const WIRE_ALIAS_OF: Readonly<Record<string, string>> = {
  "deepseek/deepseek-chat": "deepseek/deepseek-v4-flash",
};

/** The id whose measurements apply to `id`: its wire alias target, else itself. */
function measuredAs(id: string): string {
  return WIRE_ALIAS_OF[id] ?? id;
}

function baseModelFor(id: string): string | undefined {
  return BASE_MODEL_OVERRIDES[id] ?? resolveModelMetadataBaseModel(id);
}

/**
 * The lab entry's own effort rungs, or `undefined` when it has none.
 *
 * This is the baseline the sync now derives from. Where the lab and this host
 * disagree, the lab wins by construction — and that has a known price, paid
 * on purpose after seven review rounds asked for it. Rungs this host accepts
 * AND measurably honours are dropped because the lab does not list them:
 * `low` on `deepseek-v4-pro` (4175 reasoning tokens against 5662 at `high`),
 * `high` on `qwen3.8-max` (2000, spending its full budget), `max` on
 * `gemini-3.7-flash` (6585 against 3841 at `high`, the largest effect measured
 * anywhere in this file), and `low`/`medium` on `gpt-5-pro` (64/256/320 on a
 * light prompt). Callers of those ids lose working levels. The measurements
 * stay in the history so the decision can be reversed with evidence in hand.
 *
 * What the doctrine buys is that re-sync cannot reintroduce a rung the lab
 * does not publish, and that this provider reads like its peers.
 */
/** What the lab's provider entry says about effort, three ways. */
export type LabLadder =
  | { kind: "effort"; values: readonly string[]; source: "lab" | "peer" }
  | { kind: "no-effort"; source: "lab" | "peer" } // the entry exists and lists toggle/budget only
  | { kind: "no-entry" }; // neither a first-party nor an OpenRouter entry for this base

export function labEffortValues(baseModelID: string): readonly string[] | undefined {
  const ladder = labLadder(baseModelID);
  return ladder.kind === "effort" ? ladder.values : undefined;
}

export function labLadder(baseModelID: string): LabLadder {
  // The lab's ladder lives on its first-party PROVIDER entry, not on the
  // shared model record: `models/<lab>/<id>.toml` carries name, family and
  // capabilities and no `reasoning_options`. So this reads
  // `providers/<lab>/models/<id>.toml`, the same file a reviewer means when
  // they say "the lab publishes".
  const slash = baseModelID.indexOf("/");
  if (slash === -1) return { kind: "no-entry" };
  // `base_model` names the METADATA lab; the ladder is under the PROVIDER
  // directory, and for `zhipuai` -> `zai`, `meta` -> `llama` those differ.
  // The first version of this lookup assumed they matched and silently kept
  // the host enum for every GLM id — the review caught it from the TOMLs.
  // The mapping is not one-to-one either: Meta's Llama cards live under
  // `llama/` but its Muse cards under `meta/`, so both the mapped directory
  // and the lab's own name are tried, and the lookup that assumed one
  // directory per lab was the second silent miss of the same kind.
  const metadataLab = baseModelID.slice(0, slash);
  const labDirs = [providerDirForMetadataLab(metadataLab), metadataLab].filter(
    (dir, index, all) => all.indexOf(dir) === index,
  );
  const name = baseModelID.slice(slash + 1);
  // A dated snapshot (`deepseek-v4-pro-0813`) has no lab entry of its own and
  // is the same control surface as the model it snapshots, so it borrows that
  // entry's ladder rather than falling through to the host's enum — which is
  // what left `0813` wider than the sibling it is a copy of.
  const candidates = [name, name.replace(/-\d{4}$/, "")].filter(
    (candidate, index, all) => all.indexOf(candidate) === index,
  );
  for (const labDir of labDirs) {
    const own = readLadder(labDir, candidates, "lab");
    if (own.kind !== "no-entry") return own;
  }
  // No first-party entry. The next-best baseline is an established peer on
  // the same surface: OpenRouter's card for the same lab id, which the review
  // names as the reference whenever the lab is silent. Its ladder is used
  // exactly like a lab ladder — intersected, never widened — and its
  // toggle-only cards count as "no effort ladder" just as a lab's would.
  // OpenRouter files Alibaba under `qwen/`, so every directory it uses for
  // the lab is tried. Only when neither exists is the model unresolved.
  const peerPaths = openrouterDirsForMetadataLab(metadataLab).flatMap((dir) =>
    candidates.map((candidate) => `${dir}/${candidate}`),
  );
  return readLadder(PEER_DIR, peerPaths, "peer");
}

/** OpenRouter's provider directory: the peer baseline when the lab is silent. */
const PEER_DIR = "openrouter";

function readLadder(providerDir: string, modelPaths: readonly string[], source: "lab" | "peer"): LabLadder {
  let parsed: Record<string, unknown> | undefined;
  for (const candidate of modelPaths) {
    const file = path.join(PROVIDERS_DIR, providerDir, "models", `${candidate}.toml`);
    try {
      parsed = readProviderModel(file);
      break;
    } catch {
      /* try the next candidate */
    }
  }
  if (parsed === undefined) return { kind: "no-entry" };
  const opts = parsed["reasoning_options"];
  if (!Array.isArray(opts)) return { kind: "no-entry" };
  const effort = opts.find((o) => o && typeof o === "object" && (o as { type?: unknown }).type === "effort") as
    | { values?: unknown }
    | undefined;
  return Array.isArray(effort?.values)
    ? { kind: "effort", values: effort!.values as string[], source }
    : { kind: "no-effort", source };
}

/**
 * `gpt-5-pro` is worth a line here because it was argued over the longest.
 * The lab publishes `["high"]`; this host accepts `low` and `medium` too and
 * ordered them on a light prompt (64/256/320). The review asked for the same
 * on a hard prompt before keeping the extras, and that probe cannot be run:
 * every level times out at the gateway on it, three of three. Under the
 * intersection the point is moot — the lab set wins and `["high"]` is what
 * ships — but the light-prompt ordering is real and is recorded so nobody
 * reads the narrower set as a finding that the rungs did nothing.
 */

/**
 * Toggle- or budget-only labs whose `reasoning_effort` on this host was
 * nonetheless measured to be live, recorded so the decision not to publish
 * them can be revisited with the evidence in hand:
 *
 *   gemini-2.5-flash-lite    low 863 -> high 2399 reasoning tokens
 *   qwen3.6-27b, qwen3.7-max, qwen3.6-35b-a3b
 *                            `low`/`medium` select the lab's thinking budget:
 *                            the gateway answers "must be greater than
 *                            thinking_budget [8192]" / "[32768]" when
 *                            max_tokens is below them.
 *
 * They are NOT published. The baseline rule is lab ∩ host, and a lab that
 * lists only a toggle or a budget has no effort ladder to intersect with; an
 * effort list here would be the host's control family under a name the lab
 * and its peers (OpenRouter: toggle only) do not use. The review held that
 * line across several rounds and it is the line this file follows: these
 * four reasoners are unresolved and skipped until either the lab publishes
 * an effort ladder or this host exposes the budget itself. The measurements
 * above stay so nobody reads the skip as a finding that the field did nothing.
 */
export const HOST_EFFORT_MEASURED_BUT_UNPUBLISHED: ReadonlySet<string> = new Set([
  "google/gemini-2.5-flash-lite",
  "alibaba/qwen3.6-27b",
  "alibaba/qwen3.7-max",
  "alibaba/qwen3.6-35b-a3b",
]);

/**
 * Ids where `reasoning_effort: none` is a measured off switch on this wire —
 * zero reasoning tokens against a non-zero count at a higher rung, with an
 * invalid value rejected so the field is known to be read. The lab sets never
 * carry `none`, so the intersection strips it; this is the only way back in.
 *
 * NOT here, deliberately: `claude-sonnet-5`, where `none` maps to `low`, and
 * `qwen3.8-max`, where it never reported a reasoning count at all.
 */
const NONE_IS_REAL_OFF: ReadonlySet<string> = new Set([
  "deepseek/deepseek-v4-pro",
  "deepseek/deepseek-v4-pro-0813",
  // Flash measured by the strongest signal there is, the side channel itself:
  // `none` returns an EMPTY `reasoning_content` where `high` returns 23469
  // characters on `v4-flash` and 12826 on `vision-exp`. `reasoning_tokens` is
  // absent rather than 0 on this link, which is why the count alone was not
  // enough to call it — the same shape was left unclaimed on `qwen3.8-max`.
  "deepseek/deepseek-v4-flash",
  "deepseek/deepseek-v4-flash-vision-exp",
  "openai/gpt-5.3-codex",
  "openai/gpt-5.6-luna",
  "openai/gpt-5.6-sol",
  "openai/gpt-5.6-terra",
  "openai/gpt-5.6-terra-pro",
  "anthropic/claude-opus-4.7",
  "anthropic/claude-opus-4.8",
]);

function baseReasoning(baseModelID: string): boolean {
  try {
    return modelMetadata(baseModelID).reasoning === true;
  } catch {
    return false;
  }
}

/**
 * Prices are quoted as `price` per `per` tokens; models.dev stores dollars per
 * million. The unit discriminator is `origin`, not `measure`: provided is
 * input, generated is output, cached is a cache read. Only text token charges
 * are taken — a model's image or audio units are a different surface.
 */
function perMillion(units: readonly z.infer<typeof PricingUnit>[], origin: string): number | undefined {
  const unit = units.find(
    (candidate) => candidate.name === "token" && candidate.content === "text" && candidate.origin === origin,
  );
  if (!unit || unit.price == null || !unit.per) return undefined;
  // Round before returning. `(0.0000000078 / 1) * 1e6` is
  // 0.0078000000000000005 in IEEE double, and `formatNumber` serializes the
  // residue verbatim — so the catalogue carried a price with fifteen decimals
  // that changes shape whenever the upstream `per` does. Six decimals is finer
  // than any published USD/MTok figure here.
  return Math.round(((unit.price / unit.per) * 1_000_000) * 1e6) / 1e6;
}

/**
 * Cache write prices. The catalog names the default write `cache_write` and
 * every other TTL `cache_write_<ttl>` (Claude rows: `cache_write` is the 5m
 * write, `cache_write_1h` the 1h one). With TTL prices, the TTL keys come
 * from the file's explicit cache capability: the unsuffixed price is its
 * first TTL and the rest must match by name, so the v2 `cache.write` map
 * carries the catalog's own price for every TTL. v1 only carries the first.
 */
function cacheWritePrices(
  id: string,
  units: readonly z.infer<typeof PricingUnit>[],
  capabilities: Record<string, unknown> | undefined,
): { v1: number; v2: number | Record<string, number> } | undefined {
  const base = perMillion(units, "cache_write");
  const byTtl = new Map<string, number>();
  for (const unit of units) {
    const ttl = /^cache_write_(\d+(?:ms|s|m|h|d))$/.exec(unit.origin ?? "")?.[1];
    const price = ttl === undefined ? undefined : perMillion(units, unit.origin!);
    if (ttl !== undefined && price !== undefined) byTtl.set(ttl, price);
  }
  if (base === undefined) {
    if (byTtl.size > 0) console.warn(`${id}: TTL cache write prices without a default cache_write; not written`);
    return undefined;
  }
  if (byTtl.size === 0) return { v1: base, v2: base };

  const cache = capabilities?.["cache"] as { explicit?: { ttl?: unknown } } | undefined;
  const ttls = Array.isArray(cache?.explicit?.ttl) ? (cache.explicit.ttl as string[]) : [];
  const [first, ...rest] = ttls;
  const matches = first !== undefined && !byTtl.has(first) && rest.length === byTtl.size && rest.every((ttl) => byTtl.has(ttl));
  if (!matches) {
    console.warn(
      `${id}: cache write TTLs ${[...byTtl.keys()].join(", ")} don't match the file's explicit cache TTLs (${ttls.join(", ") || "none"}); only the default write is written`,
    );
    return { v1: base, v2: base };
  }
  return { v1: base, v2: Object.fromEntries([[first, base], ...rest.map((ttl) => [ttl, byTtl.get(ttl)!])]) };
}

/**
 * The catalog's pricing schedule as a multiplier, or undefined when the model
 * has none. Two shapes are accepted. DeepSeek's peak pricing: one weekday rule
 * over UTC windows that scales every price by the same factor, and calendar
 * rules at a higher priority that keep the regular prices (public holidays).
 * A promotion: a single rule that scales every price by the same factor (0 when
 * free) until its `effectiveUntil` time, written as a date window; once that
 * time has passed the regular prices apply and there is no multiplier.
 * A price change: a single rule that replaces the prices from its
 * `effectiveFrom` time, each by its own factor (Gemini 4's 1.25x input from
 * 2027-01-12), written as a date window with a factor per price; once that time
 * has passed the rule's prices are the regular ones (see regularUnits).
 * Anything else throws, and parseModels fails the sync run on it.
 */
export function peakMultiplier(
  schedule: z.infer<typeof PricingSchedule> | null | undefined,
  now: Date = new Date(),
): { when: Record<string, unknown>; factor: CostFactorV2 } | undefined {
  if (schedule == null || schedule.rules.length === 0) return undefined;
  if (schedule.timezone !== "UTC") throw new Error(`pricing schedule in ${schedule.timezone}, not UTC`);
  const change = schedule.rules.find((rule) => rule.when.effectiveFrom != null);
  if (change !== undefined) {
    const start = priceChangeStart(schedule, change);
    return start.ms > now.getTime() ? priceChangeMultiplier(schedule, change, start) : undefined;
  }
  const priced = schedule.rules.filter((rule) => scheduleFactor(schedule.defaultUnits, rule.units) !== 1);
  const peak = priced[0];
  if (priced.length !== 1 || peak === undefined) throw new Error(`expected one priced schedule rule, found ${priced.length}`);
  if (peak.when.effectiveUntil != null) return promoMultiplier(schedule, peak, now);
  const { weekdays, windows, calendar } = peak.when;
  if (calendar != null || !weekdays?.length || !windows?.length) throw new Error(`schedule rule ${peak.id} is not a weekday time window`);
  const days = weekdays.map((day) => UtcDayV2.parse(day.toLowerCase()));
  // `utc_hours` compares HH:MM strings, so an overnight or unpadded window would never match.
  for (const window of windows) {
    if (!/^\d{2}:\d{2}$/.test(window.start) || !/^\d{2}:\d{2}$/.test(window.end) || window.start >= window.end) {
      throw new Error(`pricing schedule rule ${peak.id} has window ${window.start}-${window.end}, not a same-day HH:MM range`);
    }
  }

  const holidays = schedule.rules.filter((rule) => rule !== peak).map((rule) => {
    const code = /(?:^|-)([a-z]{2})-public-holidays$/.exec(rule.when.calendar?.id ?? "")?.[1]?.toUpperCase();
    if (rule.priority <= peak.priority || code === undefined) throw new Error(`unsupported schedule rule ${rule.id}`);
    return HolidayV2.parse(code);
  });
  if (holidays.length > 1) throw new Error("more than one holiday calendar in the pricing schedule");

  return {
    when: {
      utc_days: { in: days },
      ...(holidays[0] === undefined ? {} : { not: { holiday: { equals: holidays[0] } } }),
      any: windows.map((window) => ({ all: [{ utc_hours: { gte: window.start } }, { utc_hours: { lt: window.end } }] })),
    },
    factor: scheduleFactor(schedule.defaultUnits, peak.units),
  };
}

// `date` compares YYYY-MM-DD and `utc_hours` HH:MM, so schedule timestamps must
// carry an explicit timezone (`Z` or `±HH:MM`) and fall on a whole UTC minute.
function parseUtcMinute(value: string | null | undefined): { ms: number; date: string; time: string } | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::00(?:\.0+)?)?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(value ?? "");
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return undefined;
  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, 0, 0);
  if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month - 1 || local.getUTCDate() !== day) {
    return undefined;
  }
  let offsetMinutes = 0;
  if (match[6] !== undefined) {
    const offsetHour = Number(match[7]);
    const offsetMinute = Number(match[8]);
    if (offsetHour > 23 || offsetMinute > 59) return undefined;
    offsetMinutes = (match[6] === "+" ? 1 : -1) * (offsetHour * 60 + offsetMinute);
  }
  const ms = local.getTime() - offsetMinutes * 60_000;
  const utc = new Date(ms);
  const utcYear = utc.getUTCFullYear();
  if (!Number.isFinite(ms) || utcYear < 0 || utcYear > 9999) return undefined;
  const iso = utc.toISOString();
  return { ms, date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

function promoMultiplier(
  schedule: z.infer<typeof PricingSchedule>,
  rule: z.infer<typeof PricingSchedule>["rules"][number],
  now: Date,
): { when: Record<string, unknown>; factor: number } | undefined {
  const { effectiveUntil, ...conditions } = rule.when;
  if (schedule.rules.length !== 1 || Object.values(conditions).some((value) => value != null)) {
    throw new Error(`schedule rule ${rule.id} combines effectiveUntil with other rules or conditions`);
  }
  const end = parseUtcMinute(effectiveUntil);
  if (end === undefined) {
    throw new Error(`schedule rule ${rule.id} ends at ${effectiveUntil}, not a whole UTC minute`);
  }
  if (end.ms <= now.getTime()) return undefined;
  const { date, time } = end;
  return {
    when: time === "00:00"
      ? { date: { lt: date } }
      : { any: [{ date: { lt: date } }, { date: { equals: date }, utc_hours: { lt: time } }] },
    factor: scheduleFactor(schedule.defaultUnits, rule.units),
  };
}

/**
 * The prices a scheduled row charges outside its multiplier: the schedule's
 * defaults, or the rule's prices once a price change has taken effect.
 */
export function regularUnits(schedule: z.infer<typeof PricingSchedule>, now: Date = new Date()) {
  const change = schedule.rules.find((rule) => rule.when.effectiveFrom != null);
  if (change !== undefined && priceChangeStart(schedule, change).ms <= now.getTime()) return change.units;
  return schedule.defaultUnits;
}

function priceChangeStart(schedule: z.infer<typeof PricingSchedule>, rule: z.infer<typeof PricingSchedule>["rules"][number]) {
  const { effectiveFrom, ...conditions } = rule.when;
  if (schedule.rules.length !== 1 || Object.values(conditions).some((value) => value != null)) {
    throw new Error(`schedule rule ${rule.id} combines effectiveFrom with other rules or conditions`);
  }
  const start = parseUtcMinute(effectiveFrom);
  if (start === undefined) {
    throw new Error(`schedule rule ${rule.id} starts at ${effectiveFrom}, not a whole UTC minute`);
  }
  return start;
}

function priceChangeMultiplier(
  schedule: z.infer<typeof PricingSchedule>,
  rule: z.infer<typeof PricingSchedule>["rules"][number],
  start: { date: string; time: string },
): { when: Record<string, unknown>; factor: CostFactorV2 } | undefined {
  const { date, time } = start;
  const factor = priceFactors(rule.id, schedule.defaultUnits, rule.units);
  if (factor === undefined) return undefined;
  return {
    when: time === "00:00"
      ? { date: { gte: date } }
      : { any: [{ date: { gt: date } }, { date: { equals: date }, utc_hours: { gte: time } }] },
    factor,
  };
}

/**
 * Each changed price's factor in the object form of a cost multiplier
 * (`{ text = { input = { price = 1.25 } } }`), or undefined when the rule
 * changes nothing. Reasoning tokens are billed at the output price, so their
 * factor must match it.
 */
function priceFactors(
  id: string,
  base: readonly z.infer<typeof PricingUnit>[],
  units: readonly z.infer<typeof PricingUnit>[],
): CostFactorV2 | undefined {
  const key = (unit: z.infer<typeof PricingUnit>) => [unit.name, unit.content, unit.origin, unit["phase"]].join("/");
  const regular = new Map(base.map((unit) => [key(unit), (unit.price ?? 0) / (unit.per ?? 1)]));
  if (units.length !== regular.size) throw new Error(`schedule rule ${id} does not price every regular unit`);
  const byPath = new Map<string, number>();
  for (const unit of units) {
    const price = regular.get(key(unit));
    if (!price) throw new Error(`schedule unit ${key(unit)} has no regular price`);
    const field = { provided: "input.price", cached: "input.cache.read", generated: "output.price" }[unit.origin ?? ""];
    if (unit.name !== "token" || !["text", "image", "audio", "video"].includes(unit.content ?? "") || field === undefined) {
      throw new Error(`schedule unit ${key(unit)} has no cost field`);
    }
    const path = `${unit.content}.${field}`;
    const factor = Math.round(((unit.price ?? 0) / (unit.per ?? 1) / price) * 1e6) / 1e6;
    if (byPath.has(path) && byPath.get(path) !== factor) throw new Error(`schedule rule ${id} scales ${path} by more than one factor`);
    byPath.set(path, factor);
  }
  const factor: Record<string, any> = {};
  for (const [path, value] of byPath) {
    if (value === 1) continue;
    const parts = path.split(".");
    let node = factor;
    for (const part of parts.slice(0, -1)) node = node[part] ??= {};
    node[parts.at(-1)!] = value;
  }
  return Object.keys(factor).length === 0 ? undefined : factor;
}

function scheduleFactor(base: readonly z.infer<typeof PricingUnit>[], units: readonly z.infer<typeof PricingUnit>[]) {
  const key = (unit: z.infer<typeof PricingUnit>) => [unit.name, unit.content, unit.origin, unit["phase"]].join("/");
  const regular = new Map(base.map((unit) => [key(unit), (unit.price ?? 0) / (unit.per ?? 1)]));
  const factors = new Set(units.map((unit) => {
    const price = regular.get(key(unit));
    if (!price) throw new Error(`schedule unit ${key(unit)} has no regular price`);
    return Math.round(((unit.price ?? 0) / (unit.per ?? 1) / price) * 1e6) / 1e6;
  }));
  if (factors.size !== 1 || units.length !== regular.size) throw new Error("schedule rule does not scale every price by one factor");
  return [...factors][0]!;
}

// An unexpected schedule fails the whole run rather than skipping the model
// (the runner skips models whose translation throws).
function assertSchedules(models: readonly AimlapiModel[]) {
  for (const model of models) {
    if (candidateID(model) === undefined) continue;
    try {
      peakMultiplier(model.pricing?.schedule);
    } catch (error) {
      throw new Error(`${model.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function isScheduled(multiplier: unknown) {
  return /"(?:utc_days|utc_hours|date)"/.test(JSON.stringify((multiplier as { when?: unknown } | null)?.when ?? {}));
}

const HOLIDAY_NAMES: Record<string, string> = { CN: "Chinese" };

function peakLine(multiplier: { when: Record<string, unknown>; factor: CostFactorV2 }) {
  if (typeof multiplier.factor === "object") {
    const date = multiplier.when["date"] as { gte: string } | undefined;
    const sameDay = (multiplier.when["any"] as Array<{ date: { equals?: string }; utc_hours?: { gte: string } }> | undefined)?.[1];
    const from = date === undefined ? `${sameDay!.date.equals} ${sameDay!.utc_hours!.gte}` : `${date.gte} 00:00`;
    const flatten = (factor: CostFactorV2, path: string[]): string[] =>
      typeof factor === "number"
        ? [`${path.filter((part) => part !== "price").join(" ")} ${factor}x`]
        : Object.entries(factor).flatMap(([part, value]) => flatten(value, [...path, part]));
    return `# Prices: the catalog's regular rate. From ${from} UTC its pricing schedule charges ${flatten(multiplier.factor, []).join(", ")} (the multiplier). ${API_ENDPOINT}\n`;
  }
  if (multiplier.when["utc_days"] === undefined) {
    const date = multiplier.when["date"] as { lt: string } | undefined;
    const sameDay = (multiplier.when["any"] as Array<{ date: { equals?: string }; utc_hours?: { lt: string } }> | undefined)?.[1];
    const until = date === undefined ? `${sameDay!.date.equals} ${sameDay!.utc_hours!.lt}` : `${date.lt} 00:00`;
    const rate = multiplier.factor === 0 ? "makes the model free" : `charges ${multiplier.factor}x`;
    return `# Prices: the catalog's regular rate. Its pricing schedule ${rate} until ${until} UTC (the multiplier). ${API_ENDPOINT}\n`;
  }
  const windows = (multiplier.when["any"] as Array<{ all: Array<{ utc_hours: { gte?: string; lt?: string } }> }>)
    .map((window) => `${window.all[0]!.utc_hours.gte}-${window.all[1]!.utc_hours.lt}`);
  const holiday = (multiplier.when["not"] as { holiday?: { equals: string } } | undefined)?.holiday?.equals;
  const except = holiday === undefined ? "" : `, except ${HOLIDAY_NAMES[holiday] ?? holiday} public holidays`;
  return `# Prices: the catalog's regular rate. Its pricing schedule charges ${multiplier.factor}x on weekdays ${windows.join(" and ")} UTC${except} (the multiplier). ${API_ENDPOINT}\n`;
}

function positive(value: number | null | undefined): number | undefined {
  return value != null && value > 0 ? value : undefined;
}

/**
 * Reads the documented `reasoning_effort` values for one model. Returns
 * undefined when the docs do not describe the control, which is treated as
 * "cannot state it" rather than "the model has none".
 *
 * One model's schema can carry the control more than once, because the request
 * body is a union of per-family variants and several of them accept it with
 * different ladders. Taking the first one found means taking whichever variant
 * happens to be earliest in the document, which drops real values: at the time
 * of writing that costs `minimal` on the gpt-5 family, `max` on claude-sonnet-4.6
 * and claude-opus-4.8, and `none` on the gemini flash models. The union across
 * every occurrence is what the endpoint actually accepts.
 */
async function fetchReasoningEffort(id: string, base: string): Promise<string[] | undefined> {
  const url = `${DOCS_ENDPOINT}?model=${encodeURIComponent(id)}&endpoint=${encodeURIComponent(CHAT_COMPLETIONS_TYPE)}`;
  let payload: unknown;
  try {
    const response = await fetch(url);
    if (!response.ok) return undefined;
    payload = await response.json();
  } catch {
    return undefined;
  }

  const measuredId = measuredAs(id);
  if (EFFORT_NOT_HONOURED.has(measuredId) || EFFORT_VALIDATED_BUT_INERT.has(measuredId)) return undefined;

  const found = new Set<string>();
  collectReasoningEffortEnums(payload, found);

  const host = [...found]
    .filter((value) => EFFORT_RANK.has(value))
    .sort((a, b) => EFFORT_RANK.get(a)! - EFFORT_RANK.get(b)!);
  if (host.length === 0) return undefined;

  return resolveLadder(id, base, host);
}

/**
 * The published ladder for `id`, given the rungs its host schema accepts.
 * Pure, so the rules can be tested without the network:
 *
 * 1. Intersect with the lab's own ladder where it has one. A rung the host
 *    offers but the lab does not is dropped even when it measures as working
 *    — that is the doctrine, costed on `labEffortValues`. An empty
 *    intersection keeps the host enum: it means the lab's rungs are refused
 *    here, not that no control exists.
 * 2. `none` is ours, not the lab's: kept only where the lab lists it or a
 *    probe showed a real off switch (`NONE_IS_REAL_OFF`), lab ladder or not.
 * 3. A measurement may narrow the result — an accepted rung that turns out
 *    inert — but never widen it past the lab.
 */
export function resolveLadder(id: string, base: string, host: readonly string[]): string[] | undefined {
  const ladder = labLadder(base);
  let values: string[];
  let lab: readonly string[] | undefined;
  // A peer's `none` is that relay's own off mapping, not the lab's word that
  // the rung exists; it is not taken on trust the way a lab-listed `none` is.
  const labSpeaks = ladder.kind !== "no-entry" && ladder.source === "lab";

  switch (ladder.kind) {
    case "effort": {
      lab = ladder.values;
      const shared = host.filter((value) => lab!.includes(value));
      // Every lab rung refused here. That is a contradiction, not a licence
      // to publish the host's rungs under the lab's name: unresolved, so the
      // model is skipped rather than shipped with an invented ladder.
      if (shared.length === 0) return undefined;
      values = shared;
      break;
    }
    case "no-effort":
      // The lab (or, failing it, the peer) has spoken and said "toggle /
      // budget, no effort ladder". There is nothing to intersect with, and a
      // host effort enum would claim a control family the baseline denies —
      // even where the field measured live (see
      // HOST_EFFORT_MEASURED_BUT_UNPUBLISHED). `[]` would claim no control,
      // which a validated field rules out. So the model is unresolved and
      // skipped.
      return undefined;
    case "no-entry":
      // Neither the lab nor the peer publishes a ladder for this model, so
      // there is nothing to intersect with and the host's enum would ship as
      // a bare schema dump. Unresolved: the model is skipped until a baseline
      // exists rather than given boilerplate rungs.
      return undefined;
  }

  const measuredId = measuredAs(id);
  const labListsNone = labSpeaks && lab !== undefined && lab.includes("none");
  const noneAllowed = labListsNone || NONE_IS_REAL_OFF.has(measuredId);
  if (!noneAllowed) values = values.filter((value) => value !== "none");
  else if (host.includes("none") && !values.includes("none")) values = ["none", ...values];

  const measured = MEASURED_EFFORTS[measuredId];
  if (measured) values = values.filter((value) => measured.includes(value));

  return values.length > 0 ? values : undefined;
}

function collectReasoningEffortEnums(node: unknown, into: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectReasoningEffortEnums(item, into);
    return;
  }
  if (node === null || typeof node !== "object") return;

  const record = node as Record<string, unknown>;
  const effort = record["reasoning_effort"];
  if (effort !== null && typeof effort === "object") {
    const values = (effort as Record<string, unknown>)["enum"];
    if (Array.isArray(values) && values.every((value) => typeof value === "string")) {
      for (const value of values as string[]) into.add(value);
    }
  }

  // Keep walking either way: the same schema can describe the control again in
  // a sibling variant of the request-body union.
  for (const value of Object.values(record)) collectReasoningEffortEnums(value, into);
}

async function attachReasoningEffort(models: AimlapiModel[]): Promise<void> {
  // Only models whose lab entry says they reason need the control documented,
  // and only those are worth a request.
  const pending = models.filter((model) => {
    if (NOT_CALLABLE.has(model.id)) return false;
    if (ALIAS_DUPLICATE_IDS.has(model.id)) return false;
    if (!isChatTextModel(model)) return false;
    const base = baseModelFor(model.id);
    return base !== undefined && baseReasoning(base);
  });

  let cursor = 0;
  const workers = Array.from({ length: Math.min(DOCS_CONCURRENCY, pending.length) }, async () => {
    while (cursor < pending.length) {
      const model = pending[cursor++];
      if (model === undefined) return;
      const base = baseModelFor(model.id);
      if (base === undefined) continue;
      model.reasoningEffort = await fetchReasoningEffort(model.id, base);
    }
  });
  await Promise.all(workers);
}

/**
 * The leading comment a card carries so a reader can see what the wire does
 * without opening this file. Only cards whose control story is not plain
 * "lab ladder ∩ host enum" get one — the ones a review has to ask about.
 */
function wireHeader(
  id: string,
  reasoningOptions: Array<{ type: "effort"; values: EffortValue[] }> | undefined,
  capabilities: Record<string, unknown> | undefined,
): string | undefined {
  const measuredId = measuredAs(id);
  const lines: string[] = [];
  if (measuredId !== id) {
    lines.push(`# Alias: answers "model" as ${measuredId.slice(measuredId.indexOf("/") + 1)}; measured through that id.`);
  }
  if (reasoningOptions !== undefined && reasoningOptions.length === 0) {
    lines.push(
      EFFORT_NOT_HONOURED.has(measuredId)
        ? "# No caller control: reasoning_effort is not read (an invalid value returns 200),"
        : "# No caller control: reasoning_effort is validated (invalid value -> 400) but low/high",
      EFFORT_NOT_HONOURED.has(measuredId)
        ? "# and toggle/budget fields are dropped by the gateway (unknown top-level keys -> 200)."
        : "# do not order reasoning tokens; toggle/budget fields are dropped by the gateway.",
    );
  }
  if (NONE_IS_REAL_OFF.has(measuredId)) {
    lines.push("# Off: reasoning_effort = none (0 reasoning tokens); no toggle field on this surface.");
  }
  const cache = capabilities?.["cache"] as { explicit?: { ttl?: unknown } } | undefined;
  if (JSON.stringify(cache?.explicit?.ttl) === JSON.stringify(["5m", "1h"])) {
    lines.push(CACHE_LINE);
  }
  return lines.length > 0 ? lines.join("\n") + "\n" : undefined;
}

function v2Capabilities(doc: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const capabilities = doc?.["capabilities"];
  return capabilities !== null && typeof capabilities === "object"
    ? capabilities as Record<string, unknown>
    : undefined;
}

const CACHE_LINE =
  `# Cache: the chat-completions catalog row prices cache writes at 5m (cache_write) and 1h (cache_write_1h), and the request schema takes cache_control { type: ephemeral, ttl: 5m | 1h }. ${API_ENDPOINT}`;

/**
 * The remote id to report for a chat candidate, or `undefined` for records
 * sync intentionally ignores: uncallable rows, dashed alias duplicates, and
 * anything that is not a text-output chat model. `sourceID` reports every
 * candidate skip in the sync report. `missingModelID` identifies unresolved
 * metadata so the runner preserves existing cards instead of deleting them:
 *
 * - No lab entry to point `base_model` at.
 * - A card already on disk that sync can no longer state (its reasoning
 *   control stopped resolving).
 *
 * Automatic issues are disabled for all these skips while the backlog is
 * audited. Missing evidence about a thinking control is not proof that no
 * working control exists; it requires research rather than an invented [].
 */
function candidateID(model: AimlapiModel): string | undefined {
  if (BLACKLISTED.has(model.id)) return undefined;
  if (NOT_CALLABLE.has(model.id)) return undefined;
  if (ALIAS_DUPLICATE_IDS.has(model.id)) return undefined;
  return isChatTextModel(model) ? model.id : undefined;
}

function issueModelID(model: AimlapiModel): string | undefined {
  if (candidateID(model) === undefined) return undefined;
  if (baseModelFor(model.id) === undefined) return model.id;
  const local = path.join(PROVIDERS_DIR, "aimlapi", "models", `${model.id}.toml`);
  return existsSync(local) ? model.id : undefined;
}

function activeModels(raw: unknown) {
  const parsed = AimlapiResponse.parse(raw);
  const retired = new Map((parsed.deprecations ?? []).flatMap((entry) =>
    [entry.id, ...entry.aliases].map((id) => [id, entry] as const),
  ));
  const today = new Date().toISOString().slice(0, 10);
  const models = parsed.data.flatMap((model) => {
    const entry = retired.get(model.id);
    if (entry?.status === "withdrawn") return [];
    if (entry?.status === "deprecated" && entry.shutdown_at !== null && entry.shutdown_at <= today) return [];
    // Superseded IDs still resolve; only an actual sunset removes them.
    return [{ ...model, deprecated: entry?.status === "deprecated" }];
  });
  indexMediaOutputs(models);
  indexAliasDuplicates(models);
  assertSchedules(models);
  return models;
}

export const aimlapi = {
  id: "aimlapi",
  name: "AI/ML API",
  modelsDir: "providers/aimlapi/models",
  // Sync owns what the catalog can state for models already on disk: pricing,
  // limits, reasoning controls, and removal once the host stops serving a
  // model (`deleteMissing`). It never creates a model: the catalog cannot
  // fully populate a new entry (no lab metadata, capabilities, or dates), so
  // Remote-only models remain report-only until the existing upstream backlog
  // has been audited. skipCreates also admits every skipped remote ID to the
  // runner's issue pipeline, independently of missingModelID; opt out here to
  // prevent another batch of issues and issue-fixer PRs.
  skipCreates: true,
  trackMissingModels: false,
  deleteMissing: true,
  authoritativeHeaders: true,
  sourceID(model) {
    return candidateID(model);
  },
  missingModelID(model) {
    return issueModelID(model);
  },
  skippedNotice(ids) {
    if (ids.length === 0) return [];
    return [
      `${ids.length} AI/ML API chat models were not written by sync. Automatic missing-model issues are disabled pending a catalog audit; skipped IDs are report-only. Existing files for skipped ids are preserved.`,
      `Skipped remote IDs: ${ids.map((id) => `\`${id}\``).join(", ")}`,
    ];
  },
  async fetchModels() {
    const [response, deprecations] = await Promise.all([
      fetch(API_ENDPOINT),
      fetch(DEPRECATIONS_ENDPOINT),
    ]);
    if (!response.ok) {
      throw new Error(`AI/ML API request failed: ${response.status} ${response.statusText}`);
    }
    if (!deprecations.ok) {
      throw new Error(`AI/ML API deprecations request failed: ${deprecations.status} ${deprecations.statusText}`);
    }
    const raw = await response.json();
    const parsed = AimlapiResponse.parse(raw);
    const retired = DeprecationsResponse.parse(await deprecations.json());
    const models = activeModels({ ...parsed, deprecations: retired.data });
    await attachReasoningEffort(models);
    return { ...parsed, data: models, deprecations: retired.data };
  },
  parseModels(raw) {
    // Replays apply the same lifecycle and cross-surface filters as live fetches.
    return activeModels(raw);
  },
  translateModel(model, context) {
    if (BLACKLISTED.has(model.id)) return undefined;
    if (NOT_CALLABLE.has(model.id)) return undefined;
    if (ALIAS_DUPLICATE_IDS.has(model.id)) return undefined;
    if (!isChatTextModel(model)) return undefined;

    const existing = context.existing(model.id);

    // AI/ML API hosts other people's models, so the entry must reference the
    // lab file instead of duplicating it. Without a lab entry to point at there
    // is nothing correct to write: inlining the metadata is what this schema
    // forbids, and authoring the lab file would mean sourcing capability data
    // the catalog does not publish.
    const base = existing?.base_model ?? baseModelFor(model.id);
    if (base === undefined) return undefined;

    // Required whenever the base model reasons. Only the API's own request
    // schema can say which values it takes, so a model whose docs stay silent
    // is skipped rather than given an invented control.
    let reasoningOptions: Array<{ type: "effort"; values: EffortValue[] }> | undefined;
    if (baseReasoning(base)) {
      // A model that reasons but honours no caller control gets an empty list:
      // the schema requires the field, and an empty one states the truth —
      // reasoning happens, nothing about it is selectable.
      if (EFFORT_NOT_HONOURED.has(measuredAs(model.id)) || EFFORT_VALIDATED_BUT_INERT.has(measuredAs(model.id))) {
        reasoningOptions = [];
      } else {
        const values = model.reasoningEffort?.filter(isEffortValue);
        if (values === undefined || values.length === 0) return undefined;
        reasoningOptions = [{ type: "effort", values }];
      }
    }

    // A scheduled row's live units are whatever applied at fetch time; the
    // regular prices are the schedule's defaults, and the peak is a multiplier.
    const schedule = model.pricing?.schedule;
    const units = (schedule && regularUnits(schedule)) ?? model.pricing?.units ?? [];
    const peak = peakMultiplier(schedule);
    const info = model.info ?? {};
    const contextLimit = positive(info.contextLength);
    const outputLimit = positive(info.outputMax);
    // Only what the catalog actually publishes. It reports a context window and
    // an output cap but no input cap, and equating the input cap with the whole
    // context would overwrite the lab's correct split (e.g. 272k in + 128k out
    // within a 400k window) with a wrong number.
    const limit =
      STALE_HOST_ROW.has(model.id) ||
      (contextLimit === undefined && outputLimit === undefined)
        ? undefined
        : {
            ...(contextLimit === undefined ? {} : { context: contextLimit }),
            ...(outputLimit === undefined ? {} : { output: outputLimit }),
          };

    // Everything else — the capability flags, description, dates, modalities —
    // is the lab's to state and is inherited. factorBaseModel drops whatever
    // matches the base, so the file carries only what is genuinely ours.
    // A row the host lists but does not price is not sellable through it, and
    // the schema (rightly) will not carry a card without a price. Skip it
    // rather than invent zeros.
    const inputCost = perMillion(units, "provided") ?? existing?.cost?.input;
    const outputCost = perMillion(units, "generated") ?? existing?.cost?.output;
    if (inputCost === undefined || outputCost === undefined) return undefined;

    const capabilities = v2Capabilities(context.v2?.(model.id));
    const cacheWrite = cacheWritePrices(model.id, units, capabilities);

    return {
      id: model.id,
      header: [wireHeader(model.id, reasoningOptions, capabilities), peak && peakLine(peak)].filter(Boolean).join("") || undefined,
      v2Set: {
        ...(cacheWrite === undefined ? {} : { "cost.text.input.cache.write": cacheWrite.v2 }),
        "cost.multipliers": (current: unknown) => {
          const kept = (Array.isArray(current) ? current : []).filter((multiplier) => !isScheduled(multiplier));
          const next = peak === undefined ? kept : [...kept, peak];
          return next.length > 0 ? next : undefined;
        },
      },
      model: factorBaseModel(
        base,
        {
          cost: {
            input: inputCost,
            output: outputCost,
            cache_read: perMillion(units, "cached") ?? existing?.cost?.cache_read,
            cache_write: cacheWrite?.v1,
          },
          // Aliases such as `-pro` and `-fast` factor onto the base model and
          // would inherit its display name, so the catalogue would list two rows
          // called "GPT-5.6 Luna". The host names them apart; carry that through
          // and the override drops itself when the names already agree.
          name:
            STALE_HOST_ROW.has(model.id) || STALE_HOST_NAME.has(model.id) ? undefined : (info.name ?? undefined),
          reasoning_options: reasoningOptions,
          modalities: HOST_INPUT_MODALITIES.has(model.id)
            ? { input: normalizeModalities(model.modalities?.input) }
            : undefined,
          status: model.deprecated ? "deprecated" : undefined,
          interleaved: INTERLEAVED_FIELD[measuredAs(model.id)]
            ? { field: INTERLEAVED_FIELD[measuredAs(model.id)]! }
            : undefined,
          limit,
        },
        limit,
        existing?.base_model === base ? existing?.base_model_omit : undefined,
      ),
    };
  },
} satisfies SyncProvider<AimlapiModel>;
