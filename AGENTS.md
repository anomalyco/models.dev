# Agent Guidelines for models.dev

Catalog-only. This file is how to add and maintain **models** and **providers**. Nothing else.

## Validate

```bash
bun validate
bun run v1:check
```

Run both after every catalog change. `bun validate` must pass before a PR is mergeable; it rejects any model file without `schema = 2`, and any model whose resolved `limit.output` or `limit.input` is larger than its `limit.context` (after the `base_model` merge), and any two paths under `models/`, `providers/` or `labs/` that differ only in case (they merge on case-insensitive filesystems). The exemption is any model whose `modalities.output` contains no text (speech, image-only, video, embedding): their audio, image or vector limits are separate from the text window. When a host's context is smaller than the lab's output, set the host's own `limit.output` (its documented cap, or the context).

`bun run v1:check` (or `bun run v1:check <ref>`) protects the published v1 API (`api.json`, etc.), which is still generated from these files. It compares the v1 output with the merge-base of `origin/dev`, lists every changed field, every model added to or removed from v1, and changed files that still use generic modalities, and exits 1 if v1 changed.

**Never break v1.** The published v1 API (`api.json` and its views) must stay backward compatible:

- **No new modalities in v1.** v1 only allows `text`, `audio`, `image`, `video` and `pdf` (`packages/core/src/schema.ts`). v2-only values (MIME types, `embedding`, `decision`, `reranking`) must translate to one of these or stay out of v1.
- **No v1 schema changes.** Don't add, remove, rename or retype v1 fields, and don't add allowed values to existing v1 enums. Those changes go in v2.
- **Data changes inside the v1 schema** (e.g. a corrected price or URL) must be clearly sourced fixes, listed in the PR, and approved by a maintainer. Run the full `bun run v1:check` and read its output.

## Two concepts: lab models vs providers

| | Lab model file | Provider model file |
| --- | --- | --- |
| **What** | Facts about a model that are true on every host | How a specific API host serves that model |
| **Where** | `models/<lab-id>/<model-id>.toml` | `providers/<provider-id>/models/.../<id>.toml` |
| **Examples** | `models/anthropic/claude-opus-4-6.toml`, `models/openai/gpt-5.4.toml` | `providers/openrouter/models/anthropic/claude-opus-4.6.toml` |
| **Contains** | name, description, family, dates, modalities, base capabilities, limits, weights, … | reasoning controls, `structured_output`, cache, service tiers, cost, `status`, APIs, and **only real overrides** |

- **Labs** create models (Anthropic, OpenAI, Google, DeepSeek, Alibaba, …).
- **Providers** host or relay them (the lab’s own API, OpenRouter, Bedrock, a random OpenAI-compatible gateway, …).
- `deprecation_date` is a host's service end date: put it in the provider file, including when the host is the lab's own API. Use a lab-level date only when it applies to every host. Leave the date unset if only the announcement or sales cutoff is known.

Filename (minus `.toml`) is the model `id`. **Never** put an `id` field in the TOML. Schema is strict (`packages/core/src/schema-v2.ts`); unknown keys fail validation.

### Lab file

```toml
schema = 2
name = "Claude Opus 5.5"
description = "…"
family = "claude-opus"
open_weights = false
knowledge = "2026-06"
release_date = "2026-09-22"
# last_updated: only when it differs from release_date

[modalities]
input = ["text", "image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf"]
output = ["text"]

[capabilities]
tools = { supported = true }
reasoning = { supported = true }
temperature = false
top_p = false
top_k = false

[limit]
context = 1_000_000
output = 128_000
```

Required: `name`, `description`, `open_weights`, `release_date`, `[modalities]`, `[capabilities]` (`tools`, `reasoning = { supported = … }`, and explicit `temperature`, `top_p`, `top_k`), and `[limit]`. Recommended: `family`, `knowledge`, `type` (defaults to `"chat"`; set it on `image`, `video`, `embedding`, `reranking`, `decision`, `transcription`, `speech`, `realtime`, and `audio` (music and sound effect generation, not speech) models), `license`, `links`, `weights`, `benchmarks`.

- `family` is one product line from one lab, of one model type. It carries the line name and the size tier (`gemini-flash`, `gemini-flash-lite`, `minimax-m`, `minimax-h-lite`), never the version, so a new version joins the existing family. Faster serving of the same model (highspeed, fast) and dated snapshots stay in the base family. A different type (video, image, speech, embedding, …) is a different family: `minimax-h` for MiniMax's video line, `minimax-image`, `minimax-speech`. Use the line's own name when it's distinct (`hailuo`, `seedance`, `nano-banana`), else `<parent>-<line>`, parent first even when the lab's product name isn't (`gemma-embedding`, not `embeddinggemma`). When no value fits, add one to `packages/core/src/family.ts` (then `bun run generate` in `packages/sdk`) instead of reusing the nearest one. OpenCode's model picker shows only the newest model per family and provider by default.
- There is no `attachment` field. It is derived from whether `modalities.input` has anything besides text.
- Use MIME types where the lab documents them (`image/png`, `application/pdf`) instead of generic `image` / `pdf`.
- Reasoning controls, `structured_output`, cache, and service tiers never go in lab files; they are per host.

### Provider model file

```toml
schema = 2
base_model = "anthropic/claude-opus-5-5"

[capabilities]
reasoning = { supported = true, effort = ["low", "medium", "high", "xhigh", "max"] }
structured_output = true
system_updates = true
effort_updates = true
cache = { explicit = { ttl = ["5m", "1h"], max_breakpoints = 4, targets = ["tools", "system", "messages"], min_tokens = 512 } }
service_tier = ["fast"]

[cost.text.input]
price = 4
cache = { read = 0.2, write = { "5m" = 5, "1h" = 8 } }

[cost.text.output]
price = 20

[[cost.multipliers]]
when = { service_tier = { equals = "fast" } }
factor = 2

[experimental.modes.fast]
body = { speed = "fast" }
```

- `cache = false` means the host doesn't cache prompts. Otherwise list the kinds it supports, `implicit` and/or `explicit`, each `true` or a details table. A kind that isn't listed isn't supported. If a host caches but doesn't say how, use `{ implicit = true }`; Anthropic-style caching that needs `cache_control` markers is `explicit`.
- Mid-conversation flags record what the API accepts, not whether the model obeys. Each one needs a message sent inside the conversation history; changing a top-level request parameter between turns never counts, even if the cache happens to survive.
  - `system_updates`: the API accepts a system/developer message after the conversation starts and keeps it in place (the cache before it survives; moved to the top or rejected = false).
  - `effort_updates`: a message in the history changes effort for the next turn and keeps the cache: OpenAI Responses `configuration_update`, Anthropic per-message `output_config`. Changing `reasoning_effort`, a thinking toggle or a budget on the next request doesn't count.
  - `tools.updates`: the tool changes a message in the history can make while keeping the cache and the leading tool list, as a list of `"add"` (declare a tool not declared before), `"remove"` (withdraw a declared tool) and `"replace"` (declare a tool under a name declared before: a redefinition, or re-adding a removed tool). Anthropic's `tool_addition`/`tool_removal` take all three. OpenAI Responses `additional_tools` takes all three on GPT-5.6 and GPT-6 (removals are announced in a developer message); on GPT-5.5 and earlier, calls to added tools come back namespaced and replays without the namespace fail, so leave it out. Kimi K3's tool-carrying system message is `["add"]`. List only what the host does by value (Anthropic `tool_reference`-only additions are tool search, not `add`), and note anything partial ("add only") in the file comment. Changing the top-level `tools` list doesn't count. Tool search is `tools.search`. Clients fold every change the list leaves out into the top-level tool list.
- These three default to false (`tools.updates` to none). Set one when a credible source says the host supports it (see **Evidence**): the host's docs or client code, the lab's docs when the host passes requests through to the lab's API, or the same host's previous model in the family on the same API. A live test is welcome, never required. A server that happens to keep the cache isn't enough. Otherwise leave it out (don't write `= false` or `updates = []`; `bun validate` rejects them). The v2 API always publishes them: `system_updates` and `effort_updates` as `true` or `false`, `tools.updates` as a list, with a left-out value published as `false` or `[]`.
- Put a flag at the top level only when it holds on every API the model lists. When it holds on some of them only, leave the top level out and set it on those APIs instead, e.g. `[api.messages]` with `capabilities = { effort_updates = true }`. The v2 API also publishes top-level `system_updates = true` and `effort_updates = true` onto each `api.<protocol>.capabilities` entry.
- Tool details (`strict`, `choice`, `search`, `freeform`, `updates`, `async`) depend on the API: OpenAI's tool search only works on Responses, Anthropic's OpenAI-compatible Chat Completions ignores `strict`, Moonshot's Responses only takes `tool_choice: "auto"`. Top-level `[capabilities] tools` values hold on every API the model lists; an API's `capabilities = { tools = { … } }` replaces any of them for that API. A value that differs by API is set only on the APIs that have it, never cancelled with `false`. The v2 API publishes the resolved values on each API (`api.<protocol>.capabilities.tools`, `updates` and `async` always stated) and keeps only `supported` on the model. `freeform` lists the formats an API accepts for custom tools, whose input is plain text instead of JSON: `"text"` (unconstrained), `"lark"` and `"regex"` (grammar-constrained). Leave it out when the API has no custom tools.
- `tools.async = true`: the API takes async tool calls, so the model keeps working while a client tool runs and the call's result arrives in a later request. OpenAI Responses: `async: true` on function and custom tools (Chat Completions ignores it). Anthropic Messages: a `tool_result` with `status: "running"`, a later result with the same `tool_use_id`, and the `wait_20261101` tool (not Message Batches, not Bedrock Converse). Set it only where the host's docs say so or a live probe proved the host passes it through: on Responses the call comes back with `async: true` and a later request without its output succeeds; on Messages a running result, then a late result for the same call, both return 200. A gateway that drops the flag or rejects `status` gets nothing. Like `updates`, leave it out rather than writing `false`; set it on the API tables that have it, or at the top level when the model lists one API.
- When you add or update an OpenAI GPT-5+ model on any host, check which `freeform` formats each of its APIs accepts. Use the host's docs, the same host's previous GPT model on the same API, or a live probe with a restrictive grammar (e.g. regex `ZZ[0-9]{3}`) whose output proves the grammar is enforced, not just accepted. Set the formats that work on the APIs where they work, leave `freeform` out where custom tools are rejected, and note the evidence in the file's header comment.

```toml
[capabilities]
tools = { supported = true, strict = true, choice = ["auto", "none", "required", "tool"] }

[api.responses]
capabilities = { tools = { choice = ["auto"], search = true } }

[api.chat-completions]
```
- A mode without a cost takes the base prices times the multiplier for its service tier: the mode's `service_tier`, or its name when unset (OpenAI's `fast` mode sets `service_tier = "priority"`).
- Web search fees go in `[cost.web_search]`: `price` is USD per 1,000 searches (or search requests, as the host bills them). Prices by search depth are `[[cost.web_search.overrides]]` with `when = { search_context_size = { equals = "high" } }`. v1 has no web search price.
- A plain-number multiplier `factor` (`factor = 1.1`) multiplies every price, `web_search` included; the object form (`factor = { text = 1.1, audio = 1.1 }`) multiplies only the prices it names, so use it when the host's multiplier covers token prices only.
- Models v1 shouldn't publish (e.g. realtime, audio, transcription and speech models) set `v2_only = true` in their lab and provider files. v1 output leaves them out; v2-only labs still work as `base_model`.
- Legacy entries kept solely for v1 compatibility (no usable on-demand route for that ID or API, while working alternatives such as inference profiles or Mantle entries are already published) may set `v1_only = true` in a provider model file (omitting the whole model from v2) or inside a single `[api.<protocol>]` table (omitting only that API from v2). Cannot be combined with `v2_only = true`, and `recommended_api` cannot target a `v1_only` API table. Always cite the dated probe or official doc link in the file's header comments.

### APIs (`[api.<protocol>]`)

A model's `[api.<protocol>]` tables (`chat-completions`, `responses`, `messages`, …) are its complete list of APIs, in order, and replace the provider's default API. Each table can set `base_url`, `path`, `sdk = { aisdk, opencodeai }` and `compatibility.reasoning_field`; anything left out comes from the provider (`base_url` from `api` or the SDK's default URL, `sdk.aisdk` from `npm`, `sdk.opencodeai` from the provider's `opencodeai`, but only when the table takes the provider's `npm`: a table naming another `aisdk` must name its own `opencodeai` or gets none). v1 only reads the first table, as its `provider` and `interleaved` fields.

```toml
[api.chat-completions]
compatibility = { reasoning_field = "reasoning_content" }
```

- API capabilities can override `system_updates`, `effort_updates`, `tools` and `reasoning`. For example, `[api.<protocol>]` can set `capabilities = { reasoning = { supported = true, effort = ["low", "high"] } }`. This replaces the entire model-wide `reasoning` object for that API. Include every supported control. Omit the override to inherit the model's settings. v1 only publishes model-wide reasoning.
- `recommended_api` (v2 only, top-level in a provider model file) names the API we recommend when the client supports it, e.g. `recommended_api = "interactions"` on a Gemini model whose first table is `[api.generate-content]`. It's an opinion, not a default: the table order still says which API clients use by default. It must name one of the model's own `[api.*]` tables (`bun validate` fails otherwise), and the v2 API always publishes it, as the first table when it's left out. Set it only where the host documents the API for that model, and leave it out when it would repeat the first table.
- `opencodeai` (provider.toml's top-level field, or `sdk.opencodeai`) is an `@opencode/ai` entry point: `@opencode/ai/providers/<path>` (e.g. `@opencode/ai/providers/openai/chat`) (the schema still accepts `@opencode/ai/protocols/<name>`, but no entry uses one: a protocol module doesn't know the host or auth). v1 never publishes it.
- An `[api.*]` table's `sdk.opencodeai` names the most specific entry point for that API: the provider's per-API path (`@opencode/ai/providers/vercel-ai-gateway/responses`) rather than its root (`@opencode/ai/providers/vercel-ai-gateway`), which belongs in provider.toml.
- Image and decision models (not their chat APIs, such as `chat-completions`, `responses` or Google's `generate-content`) use `@opencode/ai/providers/<P>/images` (or `/interactions-images` on Google's `interactions` API) or `@opencode/ai/providers/<P>/decisions`, where `<P>` is the package root the provider's chat models use (`google`, `openrouter`, `openai-compatible`, …, without a `/chat`, `/responses` or `/messages` suffix). A provider with no chat models uses its own `@opencode/ai/providers/<id>` package if one exists, else `openai-compatible`. Don't name a `protocols/*` module here: it doesn't know the host or auth.
- Transcription models use `@opencode/ai/providers/<P>/transcriptions` where `<P>` serves the model's transcription API (`openai`, `opencode`, `google`, `google-vertex`, `deepgram`, the last with the host's `base_url` for Deepgram-compatible hosts). Other hosts of OpenAI's `/audio/transcriptions` use `@opencode/ai/providers/openai-compatible/transcriptions` and keep the host's `base_url`. Don't name a `protocols/*` transcription module: it doesn't know the host or auth.
- Speech models follow the same rule with `@opencode/ai/providers/<P>/speech` (`openai`, `google`, `google-vertex`), else `@opencode/ai/providers/openai-compatible/speech` for hosts of OpenAI's `/audio/speech`, keeping the host's `base_url`.
- Decision APIs differ in wire format (OpenAI Decisions, System One, Gemini Decisions, Cloudflare `/ai/run`), and there is no `openai-compatible/decisions`. A `systemone` table on a host without its own package uses `@opencode/ai/providers/typesafe-ai/decisions` and keeps the host's `base_url`. OpenCode Zen uses `@opencode/ai/providers/opencode/decisions`.
- `"none"` in `sdk.aisdk`, `sdk.opencodeai` or the provider's `opencodeai` says no package supports that API: nothing is filled in (e.g. `sdk = { aisdk = "none" }` on a decision model's `[api.systemone]`).
- `path` is the request path appended to `base_url`, set only when a host departs from its protocol's usual path. `systemone` normally posts to `{base_url}/systemone`; Inception serves the same body at `/v1/decisions`, so its `[api.systemone]` sets `base_url = "https://api.inceptionlabs.ai/v1"` and `path = "/decisions"`. v1 never publishes it.
- `compatibility.media_input` (v2 only, `systemone` tables only) says where a System One host wants media (images, audio, video), named after where it goes in the request body: `"assets"` (the default: TypeSafe's `assets` map, referenced by name from `state`, plus the `TypeSafe-Danger-Zone-Images: true` header), `"state"` (media items such as `image_url`, `input_audio` and `video_url` inside a `state` list) or `"root"` (one top-level list per media kind: `images`, `audio`, `videos`, as Cloudflare Clef, Ollama, llama.cpp and AMD take). Set it on media models whose host isn't the default. `compatibility.reasoning_field` is only allowed on `chat-completions` tables.
- `compatibility.max_tokens_field` (v2 only, `chat-completions` tables only) names the output-token cap field. Leave it out for hosts that take OpenAI's current `max_completion_tokens`; set `"max_tokens"` where the host only takes the older field (documented, or rejects/ignores `max_completion_tokens`).
- Name the protocol by its wire format, not the model type, nor the host's path. `decisions` is only OpenAI's Decisions format; every host that takes System One's `{model, state, questions}` body is `systemone`, whatever its path. `gemini-decisions` is Google's Decisions API (`{model, input, questions}` with Interactions content blocks), which uses `@opencode/ai/providers/google/decisions`. `realtime` is OpenAI's Realtime API; Google's Live API is `bidi-generate-content`, its Live Interactions API (WebRTC and WebSocket sessions on `/v1beta/interactions`) is `live-interactions`, and Lyria RealTime is `bidi-generate-music` (after their `BidiGenerateContent` / `BidiGenerateMusic` WebSocket methods). Amazon Bedrock's model-native operations are `invoke-model`, `start-async-invoke` and `invoke-model-with-bidirectional-stream` (`InvokeModel`, `StartAsyncInvoke`, `InvokeModelWithBidirectionalStream`); Converse is `converse`.
- `legacy_shape = "responses" | "completions"` is v1-only: it keeps a v1 `provider.shape` that repeats the SDK's default. Sync writes and keeps it; don't add it by hand.
- `legacy_interleaved = true` is v1-only: it keeps v1's bare `interleaved: true` (replaying reasoning is the default in v2). Sync writes and keeps it; don't add it by hand.

## When to use `base_model` (blocker)

**If the provider did not create the model, the provider entry must use `base_model`.**

1. Identify the underlying lab model.
2. If `models/<lab>/<model>.toml` is missing, **add it** (a complete lab file, not a stub) under the lab that made the model, then point `base_model` at it.
3. Provider file stays override-only (see below).

### Exceptions (full inline definition allowed)

Use a full standalone provider model file (every required lab field plus provider fields, no `base_model`) only when:

- The provider **is** the lab (first-party host of its own model), **or**
- The model is **unique to that host**: private beta alias, custom/fine-tune, or something with no sensible shared lab identity elsewhere.

If you can name the lab model, it belongs in `models/` and the host uses `base_model`. Do not skip creating `models/` just because the file did not exist yet.

### Override-only provider files

After `base_model = "…"`, write **only** provider-specific fields or values that **differ** from the base. Never restate identical data.

**Do not copy from base when unchanged:** `name`, `description`, `family`, dates, `knowledge`, `open_weights`, `temperature` / `top_p` / `top_k`, matching `[modalities]` / `[limit]`, etc.

**Usually provider-authored:** `capabilities.reasoning` controls, `structured_output`, `cache`, `service_tier`, mid-conversation flags, `[cost.*]`, `status`, `[api.*]`, `experimental`, plus real deltas (smaller context, PDF-only input, different display `name`).

Optional:

```toml
base_model_omit = ["limit.input"]  # drop inherited keys after merge
```

### Merge behavior

- Plain objects (`[limit]`, `[modalities]`, `[capabilities]`, inline tables like `reasoning = { … }`) → deep-merge
- Arrays and primitives → child replaces parent
- Omitted fields → inherited from `models/`
- `base_model` / `base_model_omit` are parse-time only; they do not appear in generated JSON
- Missing `base_model` target → validation error

## Evidence

Every value needs a credible source, not a live test. Use the best one you have:

1. The host's own docs, catalog API or client code. GitHub's docs and VS Code's Copilot extension count for Copilot, for example.
2. The lab's docs, when the host relays the lab's API.
3. The same host's previous model in the family, on the same API. A new model keeps the flags, tool details and controls its predecessor has there unless something says otherwise.
4. Other hosts relaying the same model.

Test live when you have a key and it's cheap, but never leave a value out only because you couldn't test it. Leave it out when nothing supports it or a source contradicts it. Note non-obvious sources in the file's header comment.

## Restricted models

Don't add provider entries for models that most of the host's users can't call: gated research previews and allowlist-only models (for example Claude Mythos on Anthropic's API). Clients show every provider model in their model lists, so people pick it and get an access error. Add them once the host makes them generally available.

## Adding a provider

```
providers/<provider-id>/
  provider.toml
  logo.svg                 # required
  models/.../*.toml
```

### `provider.toml`

```toml
name = "Example"
npm = "@ai-sdk/openai-compatible"   # or the native AI SDK package
opencodeai = "@opencode/ai/providers/openai-compatible" # the host's own entry point if @opencode/ai has one
env = ["EXAMPLE_API_KEY"]
api = "https://api.example.com/v1" # required for openai-compatible
doc = "https://example.com/docs"
```

Every provider sets `opencodeai` for its default API (`npm` + `api`); the generator doesn't guess it. Use the host's own `@opencode/ai/providers/<host>` entry when there is one, else the generic one for the protocol (`openai-compatible`, `openai-compatible/responses`, `anthropic-compatible`), or `"none"`.

A v1-only alias provider (for example `azure-cognitive-services`) has a `provider.toml` with `[v1_alias] provider = "<id>"`, plus optional `env` renames for `${VAR}` templates, and no `models/` directory. Edit models in the target provider.

### Logo (blocker for new providers)

- Path: `providers/<provider-id>/logo.svg`
- Use `currentColor` for fills/strokes; no hardcoded colors, no fixed width/height
- Prefer square `viewBox` (e.g. `0 0 24 24`)
- Plain drawing markup only: no scripts, event handlers, `foreignObject`, animation or links to other files (`bun validate` checks this against the allowlist in `packages/core/src/logo.ts`)

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">
  <!-- paths -->
</svg>
```

### Sync modules (recommended, not a blocker)

If the provider has a rich catalog API that can populate model data or authoritatively remove models it no longer serves, add a sync module (see `sync.md`). Thin endpoints stay hand-authored. Sync patches files in place: it updates the fields it owns and keeps everything else (cache, overrides, multipliers, cache TTLs). If a patch can't reproduce the synced fields, sync leaves the file and reports a notice.

## Lab pages (`labs/<lab-id>/`)

A lab's `logo.svg` (same rules as provider logos) and optional `lab.toml` feed the website's lab pages only; neither is in the v1 or v2 API. `lab.toml` is v2 and holds the lab's display name and description (each optional, at least one required):

```toml
schema = 2
name = "Voyage AI"
description = "One or two sentences on what the lab builds."
```

- `name` is the lab's official name and capitalization, from its own site or Hugging Face org. Without it, the site uses the name of the provider with the same id, else title-cases the id (`voyageai` → "Voyageai"), so set it whenever that comes out wrong. Note the source in a header comment when it isn't obvious.
- Don't write a `description` you can't source; a name-only `lab.toml` is fine.

## Cost (always USD)

- **Token prices are USD per million tokens.** Never publish EUR, CNY, CHF, etc. as if they were USD. Convert and note rate/date in a **top-of-file** comment.
- Text prices live in `[cost.text.input]` (`price`, `cache = { read, write }`) and `[cost.text.output]` (`price`, `reasoning`). Audio/image/video use `[cost.audio.input]` etc.; non-token units set `unit` (`character`, `image`, `megapixel`, `second`, `minute`; priced per unit).
- v1's single output price always uses `cost.text.output`; image output prices are v2-only. Models without a per-token text input/output pair have no v1 cost, and per-image or other non-token prices also stay v2-only.
- Cache writes with several TTLs: `write = { "5m" = 6.25, "1h" = 10 }`. v1 only gets the first TTL listed.
- **Context-based pricing → overrides** keyed on `context`. The threshold is where that band starts; no duplicate thresholds.
- Service tiers, regions, and time-of-day pricing → `[[cost.multipliers]]`.
- Batch API prices → `capabilities.batch = true` plus a `[[cost.multipliers]]` with `when = { batch = { equals = true } }`, as a factor naming the modalities it discounts (`factor = { text = 0.5 }`, plus `image = 0.5` on image models), so `cost.web_search` keeps its price unless the host discounts it too. Set it only where the host's batch API serves the model (its model page or Models API says so) and publishes the batch price; a batch price without `capabilities.batch` fails `bun validate`. Which batch API to call follows from the provider, so nothing else describes it. When batch discounts some prices and not others (cache reads or cache storage at full price), name each price in a nested factor (`factor = { text = { input = { price = 0.5 }, output = 0.5 } }` leaves cache prices alone). When batch bills cached tokens at another price, add a `[[cost.text.input.overrides]]` under the same `when` with that cache price; the multiplier applies after it. The OpenRouter and Vercel syncs write both from the catalogs' batch variants (`sync.md`, Batch Variant Notes); don't hand-edit them there.

```toml
[cost.text.input]
price = 2.5
cache = { read = 0.25 }

[[cost.text.input.overrides]]
when = { context = { gt = 272_000 } }
price = 5
cache = { read = 0.5 }

[cost.text.output]
price = 15

[[cost.text.output.overrides]]
when = { context = { gt = 272_000 } }
price = 22.5
```

### Comments in TOML

Sync re-serializes many provider files and **drops every comment except a leading header block**. Put sources/rationale **above the first key** (before `schema = 2`). Short comments next to the reasoning controls for exact API syntax are fine when the file is not sync-owned.

## Reasoning controls

Any provider model whose resolved `capabilities.reasoning.supported` is `true` **must** author its controls for **this host’s** API in `[capabilities] reasoning = { … }`. Details: `.opencode/skills/audit-reasoning-options/SKILL.md`.

| Key | Meaning |
| --- | --- |
| `toggle = true` | Same model ID can be turned on/off via a request field |
| `effort = [...]` | Graded levels (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), sorted low to high |
| `budget = {}` / `budget = { min = 1_024 }` | A real reasoning-token budget field |
| `default = { type = "effort", value = "high" }` | Optional default (`toggle` / `effort` / `budget`) |
| none of the above | Always-on, no caller control |

An API's `effort` list can also include `disabled` when the host accepts that wire value. Keep it out of model-wide lists and defaults. `none` means reasoning is off.

### 1. Classify the host (not the npm package)

| Host kind | Who | How to pick controls |
| --- | --- | --- |
| **First-party lab** | Provider **is** the lab (OpenAI, Anthropic, DeepSeek, Alibaba, Google, …) | Match that lab’s real API and existing `providers/<lab>/` entries for the same generation. |
| **Multi-model relay / gateway** | Hosts many labs’ models (OpenRouter, Bedrock-as-relay, random OpenAI-compat aggregators, …) | Copy the **underlying model’s** controls from the lab’s provider entry + established same-surface peers. |

**`npm = "@ai-sdk/openai-compatible"` does not mean “gateway.”** DeepSeek and Alibaba are first-party labs that use that package with **lab-specific** fields (`thinking.type`, `enable_thinking`, `thinking_budget`, …). Classify by **who runs the API**, not by the AI SDK package name.

### 2. Baseline effort = native / peer set (not a fixed enum)

Do **not** invent a universal `low`/`medium`/`high` for every reasoner.

1. Open `providers/<lab>/models/…` for the underlying model (and 1–2 solid peers on the same kind of host).
2. Author **that** effort list (and toggle/budget if those entries have them and this host exposes the same kind of control).
3. Common cases:
   - GPT-style on relays → often `low` / `medium` / `high` (add `none` / `xhigh` only if native/peers have them)
   - DeepSeek V4 → `toggle` + `low` / `high` / `max` (no `medium`; the lab maps minimal→low and medium/xhigh→high)
   - Always-on / no control → `reasoning = { supported = true }`
4. On relays: **do not** leave controls out just because you could not re-test this host. No controls means **no caller control**, not uncertainty.
5. Never invent `budget` unless this host (or the lab API it clearly proxies) has a real **reasoning** budget field. Not `max_tokens`.

### 3. Toggle

Same model ID, on and off, via a known request field. Separate `-thinking` / instruct IDs are not a toggle.

| Host control | Author |
| --- | --- |
| Effort includes `none` **and** other graded levels | **Only** `effort` with `none`; **no** `toggle` |
| Separate on/off control **and** graded effort (no `none` in effort) | `toggle = true` **+** `effort` with the **actual** levels |
| Binary on/off only | `toggle = true` alone |

Every `toggle` needs a **leading top-of-file comment** with the exact wire path (sync strips mid-file comments).

```toml
# Toggle: thinking.type = enabled|disabled
# Effort: reasoning_effort = low|high|max
schema = 2
base_model = "deepseek/deepseek-v4-pro-0813"

[capabilities]
reasoning = { supported = true, toggle = true, effort = ["low", "high", "max"] }
```

```toml
# Toggle: enable_thinking true|false
# Budget: thinking_budget (integer reasoning tokens)
schema = 2
base_model = "alibaba/qwen3.5-plus"

[capabilities]
reasoning = { supported = true, toggle = true, budget = {} }
```

```toml
# Off is effort=none; graded levels, no toggle
schema = 2
base_model = "openai/gpt-5.4"

[capabilities]
reasoning = { supported = true, effort = ["none", "low", "medium", "high", "xhigh"] }
```

## Platform naming quirks

### Bedrock

- Dated: `-v1:0` suffix (`anthropic.claude-3-5-sonnet-20241022-v1:0.toml`)
- Latest/undated: bare `-v1` (`anthropic.claude-opus-4-6-v1.toml`)
- Region prefixes: `us.`, `eu.`, `global.` (default has no prefix)

### Vertex AI

- Dated: `@YYYYMMDD` (`claude-opus-4-5@20251101.toml`)
- Latest/undated: `@default` (`claude-opus-4-6@default.toml`)

## Review checklist

### Blockers

- [ ] Every model file is v2 (`schema = 2`)
- [ ] New provider has compliant `logo.svg`
- [ ] Non-lab hosts use `base_model`; missing lab metadata was **added** under `models/` when needed (complete lab file, not a stub)
- [ ] Provider `base_model` files are override-only (no duplicated identical fields; no provider-only keys like reasoning controls, cache or cost in `models/`)
- [ ] Reasoning models have host-specific `capabilities.reasoning` controls per policy above
- [ ] Costs are USD
- [ ] `bun validate` passes
- [ ] v1 is not broken: no new v1 modalities, fields or enum values; every `bun run v1:check` change is a sourced fix, listed in the PR and maintainer-approved

### Strongly recommended

- [ ] PR body cites pricing/docs/API for data changes
- [ ] Sync module if the provider catalog is rich enough (`sync.md`)
- [ ] Leading TOML comment for sources on hand-authored files
