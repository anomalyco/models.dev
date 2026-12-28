# Cloudflare AI Gateway Provider

Cloudflare AI Gateway relays third-party labs (Anthropic, OpenAI, Google, xAI, Alibaba,
DeepSeek, Moonshot, …) through a single endpoint. This provider's model files are **derived**
from Cloudflare's own live catalog, with human curation reduced to the few things the catalog
can't express.

**Scope: proxied third-party models only.** Cloudflare's own Workers AI (`@cf/...`) models are
a different pathway — hosted on Cloudflare, CF-token auth, per-model agreements — and live in
their own provider, [`cloudflare-workers-ai`](../cloudflare-workers-ai/). They are deliberately
not mirrored here.

## How it works

One command regenerates every model TOML:

```bash
CLOUDFLARE_API_TOKEN=xxx CLOUDFLARE_ACCOUNT_ID=xxx bun run cloudflare-ai-gateway:generate
```

The sync also accepts `CLOUDFLARE_PRODUCTION_API_TOKEN` and
`CLOUDFLARE_PRODUCTION_ACCOUNT_ID_AI_GATEWAY_SANDBOX` directly.

It reads two live Cloudflare sources plus one local curation file:

- **Proxied catalog** — `GET /accounts/{id}/ai/catalog/models`. The source of truth: one
  canonical (dotted) `model_id` per model, description, context limits, and pricing.
  This is why ids look like `anthropic/claude-haiku-4.5`, not `claude-haiku-4-5`.
- **Per-model catalog schema** — `GET /accounts/{id}/ai/catalog/models/{id}/schema`. Used to
  derive effort values when it enumerates them. A `thinking` or `enable_thinking` field does
  not establish that this route can turn reasoning off; toggles and controls missing from
  the schema are curated (see below).

Everything the generator can read is derived: `[cost.*]`, `limit.context`, and the reasoning controls
(`capabilities.reasoning`).
`name` and `description` are intentionally **not** written — they inherit from `base_model`
(models.dev's canonical copy), since the catalog only carries Cloudflare's own casing and
marketing copy. Anthropic/OpenAI also get an `[api.messages]` / `[api.responses]` table pointing at their native SDK so
consumers route to the Messages/Responses endpoint rather than the generic compat transform.

The generator emits override-only `base_model` stubs (see the repo `AGENTS.md`): the lab
metadata lives under `models/<lab>/`, and each provider file only records real deltas.

### Speech, transcription, image and video models

`Text-to-Speech`, `Automatic Speech Recognition`, `Text-to-Image`, `Image-to-Image`,
`Text-to-Video`, `Image-to-Video` and `video-to-video` catalog rows are written as complete
v2-only files (`schema = 2`, `v2_only = true`), so they stay out of the v1 API:

- `base_model` points at a lab file of the same type (`speech`, `transcription`, `image`,
  `video`). Ids that
  match a lab file without punctuation (`eleven-v3` → `eleven_v3`) resolve on their own; other
  aliases are mapped in `curation.toml`. An image or video row may also point at a chat lab
  whose outputs include that media type (Arrow 2 writes SVG); the file then sets `type`. Any
  other lab of another type fails the sync.
- `[api.workers-ai-run]` is the REST API's universal endpoint: `POST {base_url}/run` with
  `{ model, input }`, where `input` follows the model's catalog schema.
- `[modalities]` comes from the schema: a TTS model's output format enum, the formats an STT
  model's file field documents, or an image/video model's prompt, image, video and audio
  fields (with the lab's MIME types) and `output_format` enum. It is written only when it
  differs from the lab.
- `[capabilities]` turns tools off when the lab has them, since the `/ai/run` schemas take
  none. Reasoning gets the effort levels the schema's `reasoning_effort` enum lists, else no
  controls.
- `[cost.*]` maps `provider_details` pricing to v2 units: `input_characters` → per 1M
  characters, `input_audio_minutes` → per minute (feature surcharges and streaming become
  conditional overrides), `*_tokens` → per 1M tokens by modality, `output_image_count` /
  `input_image_count` → per image (`output_size_*` and `mp_*` bands become resolution and
  megapixel overrides), equal first/extra megapixel prices → per megapixel, and video
  `default` → per second of output, with resolution, audio, clip-length, input-video and
  draft keys as overrides. If any pricing key has no mapping, the file gets no cost and
  its header lists the keys.
- `name` is written only for aliases whose catalog name is more than the lab name with a vendor prefix.

Decision models (a `Text Generation` row whose lab file has `type = "decision"`, such as TypeSafe
Jev) get the same `[api.workers-ai-run]` table: they answer only on `POST /ai/run`, with a System
One body as `input`.

Music, document and realtime (`websocket`) tasks aren't synced, and image/video ids without
a lab file are in `skip` until one is added.

### `--check`

```bash
bun run cloudflare-ai-gateway:generate --check
```

Exits non-zero if the committed TOMLs are out of date with the live catalog + curation.
The same shared provider runs hourly; use `--check` for local drift checks.

### Offline / fixtures

Set `CF_AIG_FIXTURE_DIR` to a directory of cached responses to run without network access
(used in tests). It expects:

- `catalog_*.json` — paginated `ai/catalog/models` responses
- `schema/<provider>_<model>.json` — one per-model catalog schema response

## curation.toml

The only hand-authored file. It holds what the catalog cannot express, or where a live
quality judgement overrides what a schema merely advertises:

```toml
# Catalog Text-Generation ids we intentionally don't publish: no lab file to map to, or
# not reachable via unified billing (BYOK-only).
skip = ["google/gemini-3.1-pro", "thinkingmachines/inkling", ...]

# Reasoning controls for native-format providers whose shape the catalog schema doesn't expose.
# Curation uses reasoning_options entries; the generator writes them as capabilities.reasoning.
[models."alibaba/qwen3.7-plus"]
note = ["Toggle: enable_thinking true|false.", "Budget: thinking_budget (integer)."]
reasoning_options = [{ type = "toggle" }, { type = "budget_tokens" }]

# structured_output is a live-tested judgement, not a schema claim.
[models."anthropic/claude-sonnet-4.5"]
structured_output = true
limit = { context = 1000000 }
reasoning_options = [{ type = "budget_tokens", min = 1024 }]
```

### What belongs in curation vs. what's derived

| Field | Source |
| --- | --- |
| `[cost.*]`, `limit.context` | derived (catalog) |
| `name`, `description`, `modalities` | inherited from `base_model` (never written) |
| `base_model` | auto-resolved from `model_id`; curated only when the file name differs |
| `capabilities.reasoning` controls | derived from the per-model `schema.input`; curated (`reasoning_options`) for native-format providers and always-on reasoners |
| `structured_output` | curated — a live-tested judgement (schema acceptance ≠ conformance) |
| `[api.<protocol>] sdk` | derived — `@ai-sdk/anthropic` / `@ai-sdk/openai` for the native-passthrough families |
| leading comments | curated — `prefix_notes` (per family, by model id prefix) followed by the model's `note` |
| `cache`, `system_updates`, `effort_updates`, `tools.updates`, cache-write TTL prices | hand-authored in the model files; sync keeps them and cites their sources through `prefix_notes` |

Reasoning controls are only written when the `base_model` has `reasoning = { supported = true }`. When a reasoning model has no derivable and no curated shape,
the generator hard-fails rather than ship an invalid file.

### Adding a model

1. Confirm it appears in `ai/catalog/models`.
2. If its canonical lab metadata is missing, add it under `models/<lab>/<model>.toml`.
3. For a model with a matching lab file, nothing more is needed — the generator auto-resolves
   `base_model`. Add a `skip` entry instead if there's no lab file to map to, or if the model
   isn't reachable via unified billing.
4. If it's a reasoning model whose knob the schema doesn't expose, add `reasoning_options` to its
   `curation.toml` entry.
5. Run the generator; `bun validate` must pass.

## Provider configuration

`provider.toml` defines how models.dev connects to the gateway:

```toml
name = "Cloudflare AI Gateway"
env = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID"]
npm = "ai-gateway-provider"
doc = "https://developers.cloudflare.com/ai-gateway/"
```

It is hand-authored and not touched by the generator.

## Known limitations

- Some native-format provider schemas omit or underspecify reasoning controls, and the
  presence of a thinking field alone is not reliable toggle evidence. Those controls must
  be curated; new reasoning models with neither effort enum nor curation hard-fail rather
  than gaining an inferred toggle or an invented empty control list.
- `structured_output` requires a live conformance test when adding a model; the schema
  advertises `response_format` even for models that don't honour it.
