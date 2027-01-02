TODO: delete

# Model Sync Scripts

Model syncs are centralized in `packages/core/src/sync/index.ts`. The runner owns file IO, TOML formatting, validation, reporting, dry runs, and deletion behavior. `packages/core/script/sync-models.ts` is only the CLI wrapper for `bun models:sync`. Individual provider sync modules only fetch source data, parse it, and translate each source model into the catalog schema.

The grouped sync targets are available for local convenience, but CI syncs each provider separately so every provider gets its own reusable automation PR.

## Commands

- `bun models:sync aggregators` syncs every provider in the `aggregators` group.
- `bun models:sync abacus` syncs only Abacus.
- `bun models:sync aiand` syncs only ai&.
- `bun models:sync openrouter` syncs only OpenRouter.
- `bun models:sync nodecode` syncs only Nodecode.
- `bun models:sync orcarouter` syncs only OrcaRouter.
- `bun models:sync ruapi` syncs only RuAPI.
- `bun models:sync cloudflare-workers-ai` syncs only Cloudflare Workers AI.
- `bun models:sync cloudflare-ai-gateway` syncs only Cloudflare AI Gateway's proxied catalog.
- `bun models:sync cloudflare` syncs the Cloudflare sync group.
- `bun models:sync sparrowcodes` syncs SparrowCodes prices and removes retired models.
- `bun models:sync commandcode` syncs Command Code prices for existing models.
- `bun models:sync direct` syncs every provider in the `direct` group.
- `bun models:sync fortytwo` updates existing Fortytwo models from the public catalog.
- `bun models:sync google` syncs only Google.
- `bun models:sync digitalocean` syncs only DigitalOcean.
- `bun models:sync xai` syncs only xAI.
- `bun models:sync respan` syncs Respan's input and output prices for existing models.
- `bun models:sync teapot-router` syncs Teapot Router token prices for existing models.
- `bun models:sync kilo` syncs only Kilo.
- `bun models:sync merge-gateway` syncs only Merge Gateway.
- `bun models:sync mistral` syncs only Mistral.
- `bun models:sync openai` syncs only OpenAI catalog availability.
- `bun models:sync ollama-cloud` syncs Ollama Cloud catalog availability.
- `bun models:sync nvidia` reports NVIDIA models missing from the local catalog.
- `bun models:sync entrim` syncs Entrim prices, lifecycle status and limits, and removes retired models.
- `bun models:sync groq` syncs Groq prices and limits for existing text models.
- `bun models:sync github-copilot` syncs GitHub Copilot pricing and removes models GitHub has retired.
- `bun models:sync tinfoil` syncs only Tinfoil.
- `bun models:sync togetherai` syncs only Together AI.
- `bun models:sync trustedrouter` syncs only TrustedRouter.
- `bun models:sync morph` syncs only Morph.
- `bun models:sync coralbricks` syncs only CoralBricks.
- `bun models:sync nearai` syncs only NEAR AI Cloud.
- `bun models:sync neuralwatt` syncs only Neuralwatt.
- `bun models:sync infer` syncs only Infer by Flow7.
- `bun models:sync obscurify` syncs only Obscurify.ai.
- `bun models:sync unrestricted` syncs only Unrestricted prices.
- `bun models:sync phala` syncs only Phala.
- `bun models:sync volcengine` syncs Volcengine Ark's public text model data.
- `bun models:sync wafer.ai` syncs Wafer list prices and limits for existing models.
- `bun models:sync aggregators --dry-run` prints changes without writing model files.
- `bun models:sync aggregators --new-only` creates new model files but skips updates and removals.
- `bun models:sync <provider> --open-issues` opens GitHub issues for missing models (on by default only when `GITHUB_ACTIONS=true`).
- `bun models:sync <provider> --no-issues` skips opening GitHub issues in Actions.
- `bun validate` validates the generated catalog after a sync.

Sync runs also write `.sync/model-sync-report.md` for the automation workflow PR body. Do not commit that report from local runs.

## Runner Responsibilities

`packages/core/src/sync/index.ts` handles the shared behavior:

- Reads existing TOML files from the provider `modelsDir`.
- Parses existing files with `Bun.TOML.parse` and `AuthoredModelShape.partial()`.
- Resolves existing `base_model` / `base_model_omit` metadata before passing local metadata to provider modules.
- Keeps an existing file's `base_model_omit` when a module returns none. A module that returns an empty list omits nothing: the file's list is removed and none is written.
- Calls the provider module to fetch, parse, and translate source models.
- Validates translated models with `AuthoredModel` before writing.
- Patches the result into the existing v2 file (new files are written in v2). Provider modules return the v1-shaped `AuthoredModel` (`reasoning_options`, `cost.input`, `tool_call`, `attachment`, `interleaved`, …), so the per-provider notes below use those names; the runner maps them to v2 fields (`capabilities.reasoning`, `cost.text.input.price`, `capabilities.tools`, modalities, `[api.*] compatibility`) and keeps v2 data it doesn't own (cache, overrides, multipliers). Hand-authored files always use v2 fields (see `AGENTS.md`).
- Gives a new file (unless `inheritPredecessorCapabilities` is false) the hand-set capabilities its catalog doesn't state from the same host's previous model in the family (`packages/core/src/sync/inherit.ts`): the latest earlier release of the same family and type, from a `base_model` file or a full file named after a lab model (a host's own alias or fine-tune doesn't count). From a predecessor with the same API tables it copies mid-conversation flags, tool details, cache, `structured_output`, batch and API-table capabilities; when no predecessor has the same tables, it copies only `system_updates`, `effort_updates` and `tools.updates` for the APIs both files list. A header line names the predecessor.
- Keeps a file's `tools.updates` and `tools.async` when a synced `tool_call` change rewrites its tools table and the model still takes tools.
- Formats TOML consistently for all synced providers.
- Compares authored TOML shapes before writing so existing factored TOMLs stay factored instead of being expanded.
- Replaces symlinked files safely by removing the symlink before writing.
- Removes existing files that are no longer present in the desired synced set.
- Writes `.sync/model-sync-report.md` for GitHub Actions.
- When `skipCreates` is set and issue opens are enabled, opens one deduped GitHub issue per remote model missing from the local catalog (via `gh`).
- When a provider selectively skips only some models, `missingModelID` can preserve existing metadata and mark those skips for the same deduped issue flow without disabling safe automatic creates.

Because the runner removes files missing from the desired set, a provider module should only skip source models when deleting existing local files for those skipped IDs is intentional.

## Missing-model GitHub issues

Providers that cannot safely auto-create TOMLs set `skipCreates: true`. In GitHub Actions (or with `--open-issues`), each skipped remote ID may open a GitHub issue unless the provider sets `trackMissingModels: false`:

1. Title: `[missing-model] <provider>: <model-id>` (stable for dedupe)
2. Labels: `automation`, `model-sync`, `missing-model`, `provider:<id>`
3. Lists existing issues (open **and** closed) with those labels; skips create when the title already exists
4. Dispatches the Issue Fixer explicitly so issues created with `GITHUB_TOKEN` can still produce PRs
5. If listing fails, creates nothing (fail closed)

Every six hours, a recovery workflow checks the oldest open issues with all three automation labels. It redispatches up to three issues that are at least one hour old and have no closing pull request, so a missed or failed Issue Fixer run does not leave them stranded. The one-hour delay keeps the recovery run from racing the initial dispatch.

Providers that can auto-create most models may instead return an ID from `missingModelID` only for `translateModel` skips that need manual metadata. The runner preserves an existing local entry for that ID while the issue is handled. Intentional skips return `undefined` and do not open issues.

Requires `GH_TOKEN` on the sync workflow step. Local runs are notice-only unless `--open-issues`. Use `--no-issues` / `--dry-run` to skip creates. Each newly opened issue explicitly dispatches the issue-fixer workflow so an agent can research the missing metadata and open a model PR.

The first Actions run may open a batch of issues per provider, including remote IDs the catalog intentionally omits (e.g. OpenAI whisper/tts/moderation surfaces, dated snapshots). This one-time volume is accepted by design: close unwanted issues once and the closed-title dedupe suppresses them permanently. If the dedupe list window (1000 labeled issues per provider) ever fills, the sync fails closed and creates nothing rather than risk duplicates.

Pioneer and Ofox track remote-only chat models as missing-model issues. Their APIs are not authoritative enough to create complete TOMLs directly, so the issue-fixer agent researches the missing canonical and provider-specific metadata before opening a PR.

Ollama Cloud tracks every remote-only ID from its public `/v1/models` endpoint as a missing-model issue. Existing provider TOMLs and entries absent from the endpoint are preserved because the inventory does not provide enough metadata to author complete entries or determine removals safely.

NVIDIA tracks remote-only IDs from its public `/v1/models` endpoint as missing-model issues, but only those the public catalog page (`https://build.nvidia.com/models.md`) also lists: the endpoint alone keeps retired IDs and omits live ones (see `providers/nvidia/provider.toml`). Existing provider TOMLs and entries absent from the endpoint are preserved.

OpenAI also sets `trackMissingModels: false`: `/v1/models` is scoped to the automation account and mixes public models with legacy, internal experiment, dated snapshot, and non-catalog IDs without lifecycle metadata. Existing OpenAI TOMLs are still preserved by the availability sync.

Google sets `trackMissingModels: false`: `/v1beta/models` does not expose lifecycle metadata and can retain shut-down models, superseded snapshots, moving aliases, and EAP IDs. Existing Google TOMLs are still updated from API-authoritative fields.

The other authenticated first-party lab syncs — Anthropic, xAI, Mistral, DeepSeek, and Moonshot AI (along with Alibaba) — also set `trackMissingModels: false` because their model-list endpoints are authenticated with account- or workspace-scoped API keys and can return non-public or early-access IDs. `trackMissingModels: false` suppresses issues for remote-only IDs; `MissingReasoningOptionsError` on a model that already has a local TOML still opens an issue because its ID is already public. First-party lab syncs (`google`, `openai`, `anthropic`, `xai`, `mistral`, `deepseek`, `moonshotai`, and `meta`) also report skipped remote models by count only in `skippedNotice` so raw IDs are not printed into public CI logs or sync PR bodies (`alibaba` returns no skipped notice). Meta keeps missing-model issue tracking enabled because it fetches only public docs without credentials.

## Provider Modules

Provider modules live in `packages/core/src/sync/providers/`. A provider exports an object satisfying `SyncProvider<SourceModel>`:

```ts
export const provider = {
  id: "provider-id",
  name: "Provider Name",
  modelsDir: "providers/provider-id/models",
  async fetchModels() {
    return fetch("https://example.com/models").then((response) => response.json());
  },
  parseModels(raw) {
    return ProviderResponse.parse(raw).data;
  },
  translateModel(model, context) {
    return {
      id: model.id,
      model: buildModel(model, context.existing(model.id)),
    };
  },
} satisfies SyncProvider<ProviderModel>;
```

Keep provider modules focused on provider-specific logic:

- Define Zod schemas for the provider API response.
- Fetch from the provider API, including auth headers when needed.
- Convert provider pricing units to per-1M-token catalog prices.
- Convert dates, modalities, limits, capabilities, and model IDs into catalog fields.
- Preserve existing hand-authored fields only when the provider API is not authoritative for that field.
- Preserve `base_model` and `base_model_omit` from existing TOMLs when updating a factored provider model.
- Return `undefined` from `translateModel` only when skipped source models should be treated as absent from the synced catalog.

Do not put TOML scanning, writing, deletion, reporting, or generic comparison logic in provider modules.

Provider sync code must use `base_model` and `base_model_omit`; do not write legacy `[extends]` tables. If a sync or generator updates a provider file that already uses `base_model`, it should keep that pointer and only write provider-specific overrides.

## Adding A Provider

1. Create `packages/core/src/sync/providers/<provider>.ts`.
2. Define strict-enough Zod schemas for the provider response.
3. Export a `SyncProvider` implementation with `fetchModels`, `parseModels`, and `translateModel`.
4. Add the provider to `providers` in `packages/core/src/sync/index.ts`.
5. Add the provider ID to an existing group or create a new group in `groups`.
6. Add any required API secrets to `.github/workflows/sync-models.yml` if the provider needs new credentials.
7. Run `bun models:sync <provider> --dry-run` to inspect the first diff.
8. Run `bun models:sync <provider>` to write files.
9. Run `bun models:sync <provider> --dry-run` again and expect a clean result.
10. Run `bun validate`.

Prefer small, provider-specific PRs when adding a provider. If the provider has ambiguous source data, keep it out of shared groups until the source-of-truth behavior is clear.

## Automation

`.github/workflows/sync-models.yml` runs every six hours and manually through `workflow_dispatch`.

The workflow:

- Checks out `dev`.
- Installs dependencies with Bun.
- Discovers sync providers with `bun models:sync --list-providers`.
- Syncs every provider in one job, running `bun models:sync <provider>` for each in turn. Each provider starts from a clean `dev` so its patch contains only its own changes. A provider that fails to sync or validate is dropped and reported; the rest still sync and publish.
- Runs `bun validate` after each provider that changed the catalog.
- Uploads the changed providers' catalog changes as patches in one artifact. This job never sees the app's key. Its built-in token can open missing-model issues and dispatch the issue fixer, but can't change `dev` or workflows.
- Runs one `publish` job with a token from the `models.dev automation` GitHub App, whose key is in the `automation` environment. It runs only the scripts in `.github/sync-models/`, not repository code, and creates or updates a provider-specific sync PR for each patch that changes only catalog TOML files. It enables auto-merge only when the sync job marked the change safe and the patch itself passes the same limits: every file is in that provider's `models/` folder, at most 10 models created, at most 10 deleted, at most 15 of both, no more than half of the provider's models deleted, and at least one model left.
- Uses `.sync/model-sync-report.md` as the PR body.
- Auto-merges syncs that `bun sync:auto-merge` marks safe. The app's PRs run `Validate Models` and its merges run `Deploy` as usual.

Each provider writes to a fixed provider branch like `automation/sync-models-openrouter`. If that provider's sync PR is already open, later scheduled runs force-update the same branch and edit the existing PR instead of creating another one. Providers do not share unmerged changes with each other; OpenRouter only uses `base_model` for model metadata entries already present on `dev`.

CI automatically picks up providers registered in `providers` in `packages/core/src/sync/index.ts`. Adding a new sync provider there is enough to get a provider-specific sync branch, labels, title, and PR naming convention. The workflow only needs manual updates when a new provider requires new secrets or other environment variables.

Actions are pinned by commit SHA. Keep new workflow actions pinned the same way.

## Fortytwo Notes

The [public catalog](https://platform.fortytwo.network/api/v1/public/catalog/models) requires no key. Use `standard_prices` in USD per million tokens because the top-level prices can include temporary promotions. Sync context and output limits, image formats, function calling, structured output and reasoning support. The catalog only indicates whether reasoning is supported. Keep the effort levels, default and alias mapping in the reviewed TOMLs, along with the lab references and family.

New paid IDs go through the missing-model issue workflow so reviewers can verify the lab and reasoning controls. Skip free variants. Report unlisted IDs for review and keep their files because a retired ID can still route to a successor. Per the [model guide](https://docs.fortytwo.network/docs/models), the existing deprecated `qwen/qwen3.8-27b` entry follows `qwen/qwen4-35b-a3b` until 2027-01-23 12:00 UTC. After that, the sync reports the missing ID for review.

## Volcengine Notes

- Source: only the public `https://ark.volcengine.com/region:cn-beijing/docs/model-list.md`. No API key or additional workflow secret is required.
- The model list has no prices, so the sync never creates files (`skipCreates`). A new public text model is reported as a missing-model issue; allowlist and invite-only rows and models on their way out are skipped.
- Existing files keep everything hand-authored: prices, price bands, cache, batch, multipliers, service tiers, reasoning controls and defaults, API tables and headers. The sync only updates limits, turns on documented tool calling and structured output (a missing label never turns them off), and sets `status = "deprecated"`.
- Only a tag saying the model is stopped now (`已停止新购` "new purchases stopped", `停止售卖`, `已停售`, `已下线`) sets `deprecated`. `即将下线` ("going offline soon") is an announced future retirement: the status is left alone and the model is reported with its date when the tag has one (Ark's stop-sale dates are on https://ark.volcengine.com/region:cn-beijing/docs/model-deprecation-notice.md). A status already in the file is never cleared.
- Reasoning labels that disagree with the file's controls are reported as notices; controls are never changed.
- Exact integer token limits update directly. A `k` value is used only when its decimal or binary reading matches the file's precise value; other values keep the existing limit and add a notice.
- Models absent from the list are kept (`deleteMissing: false`). Malformed tables, duplicate IDs and an empty inventory fail before any write.

## Eden AI Notes

- Source endpoint: `https://api.edenai.run/v3/models?view=models`; no authentication required. It lists one entry per routable model name (`claude-sonnet-5.5`), which Eden AI routes to one of the providers nested under `endpoints` (https://www.edenai.co/docs/v3/llms/provider-routing).
- IDs are the routable names. Provider IDs (`anthropic/claude-sonnet-5-5`) and their regional variants stay callable but are not listed, so a model appears once.
- Model-level values summarise the providers: `pricing` is the price list of the cheapest one, `context_length` the largest window, `capabilities` everything at least one supports. A call routed to another provider is billed at that provider's rates.
- A new name starts from the provider ID file it replaces, the lab's own API first: the leading comment, authored reasoning controls, output cap, cache settings, `[api.*]` tables and the MIME types of each listed media kind carry over. The provider ID file is then removed as absent from the source.
- Latest aliases (`alias_of` plus an ID ending in `-latest`) get a distinct display name such as `Claude Fable Latest (Claude Fable 5.1)` so they do not collide with the versioned target in UIs that key on `name`. A name that resolves onto another model's lab entry is suffixed with its ID, e.g. `GLM-5.3 (glm-5.3-fast)`.
- Reasoning effort options are derived from the lab's provider entry. A toggle-only or budget-only control is not an effort list; do not invent effort levels.
- When the effort mapper cannot resolve controls, preserve the existing file's authored reasoning controls (`capabilities.reasoning`) while syncing other authoritative fields. Do not replace authored toggle, effort, or budget controls with `[]`.
- New reasoning models with neither a resolved mapping nor authored controls remain skipped for manual authoring. No empty placeholder is generated, so the normal auto-merge policy remains unchanged; legitimate always-on `[]` entries are not blanket-blocked.
- IDs absent from the upstream catalog are removed. A response that is not the routable-name listing fails the sync before any file is touched.

## Command Code Notes

- Source endpoints: `https://commandcode.ai/models.data` for prices (the React Router data payload behind https://commandcode.ai/models, decoded from turbo-stream) and `GET https://api.commandcode.ai/provider/v1/models` for the served IDs; no authentication required. The payload has no stability promise, so a failed request, an unknown turbo-stream entry, a missing `routes/models/index` route or fewer than 80 models on either side fails the sync before any file is touched.
- Update-only for text token prices: input, output, cache read and cache write, plus context tiers. Prices are the billed `rates`, so open-ended deals (no `expires`, such as MiniMax-M3's 50% off) stay in the price. A deal with an `expires` date is a temporary promo: on IDs that don't end in `:free` the sync writes the standard `listRates` and reports the deal and its expiry so a human can add the dated `cost.multipliers` entry (a dated deal without `listRates` fails the sync); `:free` IDs keep their billed $0. Tier labels (`≤ 256K`, `> 256K`) are decimal (256K is `gt = 256_000`, as in the lab files); a tier with the same rates as the band below it, or one starting at or past the model's context window, is left out. Limits, capabilities and reasoning controls stay hand-authored.
- Time-of-day models list off-peak rates; the peak factor stays in the file's `cost.multipliers`. The report flags a model whose peak/off-peak ratio no longer matches its multiplier, or that has time-of-day prices but no multiplier. Future `scheduledChange` prices are reported, never applied early.
- Only IDs the API serves are synced: priced IDs the API doesn't list are ignored, and served IDs without a price are named in the report. New remote IDs are listed in the report instead of opening missing-model issues, since their reasoning controls need research. Nothing is deleted when a model drops out of the API; the report names it for review.

## SparrowCodes Notes

- Implemented in `packages/core/src/sync/providers/sparrowcodes.ts`. Source endpoint: the public `https://api.sparrowcodes.com/v1/models`, no authentication required. Fewer than 50 models or duplicate IDs fail the sync before any file is touched.
- Owns the text input, output and cache read prices (`pricing_usd`, USD per 1M tokens) and the input and output prices of every long-prompt band in `long_context` and `longer_tiers` (`from_prompt_tokens` is inclusive, so the tier size is one below). If the API omits a cache read price, the file's is kept and reported. A $0 input or output price is treated as an API mistake: the file's prices are kept and reported.
- The API has no cache write prices and no long-prompt cache prices. Those stay hand-authored; the report flags a file whose prices or band boundaries changed so they can be checked.
- Limits, modalities and reasoning controls stay hand-authored: `context_length` and `max_output_tokens` can exceed the lab's documented limits, and the API has no reasoning controls.
- A model that leaves the list is removed (`deleteMissing: true`); one listed with `available: false` is kept and reported. New IDs open missing-model issues, except test, unavailable and $0 models. `sparrow/free` is ignored because API keys can't call it, and `sparrow/auto` has no price of its own.

## Concentrate Notes

Concentrate is implemented in `packages/core/src/sync/providers/concentrate.ts`.

- Source endpoint: `https://api.concentrate.ai/v1/models`; no auth required. One page lists every model with its routes, prices and per-route capabilities.
- Every model maps to a `base_model`; IDs that need more than dots-for-dashes or an `-it` / `-instruct` suffix are listed in `BASE_MODEL_ALIASES`. Models without a lab entry are reported as missing models.
- Concentrate routes each request to a route that serves the features it uses, so tools, attachments and effort levels count when any route serves them. PDF input follows each route's `supports.input.file.pdf`; Concentrate accepts PDFs for models without native document input too. Limits are capped at the lab's, and a file that lowers them names the source values in its header.
- Concentrate picks a route per request, so each price is the most expensive route's at that prompt size (an upper bound for requests at the default service tier): the standard price, `input_gte` tiers from any route as context overrides, cache reads/writes and web search. Prices a caller opts into with `service_tier` (such as `priority`) are not published. A model whose route bills cache reads is marked as caching, `{ implicit = true }` unless the reference entry details it.
- Reasoning copies the lab's first-party controls (else OpenRouter's, else another peer's) on the levels Concentrate accepts, with `none` as the off switch. An off switch with no graded levels (a lab toggle) is published as `toggle`, with `reasoning.effort = none` as its wire path; the full list the routes accept is never published. A reasoning model left with no controls where the reference has them is skipped unless a live probe showed it always on (`ALWAYS_ON`). Claude keeps Anthropic's toggle, budget and cache and is served over Messages; when Anthropic's file is gone (a retired model a cloud still serves), they come from the file of a cloud Concentrate routes it to (Bedrock, Vertex, Azure), matched by lab ID or one of the catalog's `aliases`; other models use the provider's Responses default, which carries reasoning natively (no `interleaved` field). Where a route accepts custom tools (`supports.tools.custom_tools`) and a live probe showed a regex grammar enforced (`GRAMMAR_ENFORCED`), the lab's `freeform` formats are published. Decision models set `structured_output` and turn off sampling flags System One does not take.
- Decision models are served over System One at `/v1/systemone`. `redact-v1` (PII redaction) is skipped.
- The module rebuilds each file from the catalog, so an existing file's `system_updates`, `effort_updates`, `tools.updates` and API-table capabilities, and the header lines that source them, are carried into the rebuilt file where it doesn't state them.
- A chat model Concentrate lists again on decision routes only (`gpt-6-luna-decisions`, GPT-6 Luna on OpenAI's Decisions API) keeps the chat model as `base_model` and is published as a v2-only `type = "decision"` model under the catalog's name: decision output, no tools or reasoning, output limit 0, implicit caching when a route bills cache reads, and `limit.input` omitted when it exceeds the context.
- `NOT_MODELS` also skips models whose Concentrate entry is being corrected, models that didn't complete a tool call end to end in OpenCode, Claude Opus 4.1, which Anthropic has retired, and models whose reasoning showed up inconsistently live, and older models with edge-case data. Removing an ID from the list brings the model back on the next sync.

## CrossModel Notes

CrossModel is implemented in `packages/core/src/sync/providers/crossmodel.ts`.

- Source endpoint: `https://www.crossmodel.ai/api/models`.
- Pricing, context/output limits, modalities, and reasoning controls come from CrossModel's public catalog.
- `structured_output` comes from `capabilities.json` (documented `/v1/models` shape) or `capabilities.structured_output.json_schema` (the public catalog); when both are absent or null, the sync preserves an existing authored override.
- `identity.release_stage = "deprecated"` sets `status = "deprecated"`; otherwise an existing status is kept.
- `capabilities.context.caching = true` sets `capabilities.cache = { implicit = true }` in v2 files that have no cache kinds yet (CrossModel documents no mechanism or TTL). Authored `implicit` / `explicit` details are kept.
- Effort lists are sorted low to high, because v2 compares them in order.
- Intrinsic model facts (`knowledge`, dates, `family`, `open_weights`) are never synced; they stay inherited from the canonical `base_model` metadata. Display names are not synced either, so v1 names remain the lab's.

## Hugging Face Notes

Hugging Face is implemented in `packages/core/src/sync/providers/huggingface.ts`.

- Source endpoint: `https://router.huggingface.co/v1/models` (`HF_TOKEN` optional). The router lists one entry per inference provider and no model-level price or context.
- Price and context follow what the OpenRouter sync publishes, OpenRouter's model-level values: the context is the largest any live provider serves (OpenRouter's `context_length`), and the price is the cheapest live provider's (lowest input + output, then highest throughput, then provider id), the provider default routing favors. Hugging Face routes language models through OpenRouter's default routing.
- Existing files are refreshed: price and context, and an output cap that follows the context (an output equal to the old context is worked out again from the lab's; a hand-set cap stays, at most the context). Reasoning controls, modalities, API tables and other comments are kept. The cache read price comes from the same cheapest live provider as the price (`pricing.input_cache_read`), unless it's above that provider's input price. It replaces the file's cache prices (the cache write is dropped) and its `# Cache read:` header line, with no notice, and a file with no cache kinds gets `capabilities.cache = { implicit = true }` (authored cache details are kept). When that provider lists no cache read, a file's cache price is hand-authored, and its header names the router provider it comes from on a `# Cache read: <provider>` line. It is kept only when that provider is the one the price now comes from and the read price isn't above the new input price. Otherwise the cache read and write prices and that line are dropped, with a notice, so one file never mixes two providers' prices. A file's own `limit.input` is kept (capped at the context). The lab's inherited `limit.input` is dropped with `base_model_omit = ["limit.input"]` while the context differs from the lab's, so it can't exceed a smaller context. The sync owns that omit entry and works it out again on every run, so it goes once the context matches the lab's; other omit entries are kept. Each file's header carries one synced `# Price and context:` line, which replaces earlier router price lines.
- New files are created only for models that map to a lab file and have a priced live provider. New reasoning models wait for hand-authored controls.
- Router IDs map to lab files by name first (the OpenRouter table, then the org's `models/` directory with precision and MoE suffixes stripped). An ID no name matches maps to the lab file whose `[[weights]]` url is exactly that Hugging Face repo (case-insensitive), for checkpoints named apart from the lab model (`MiMo-V2.6-Flash-RL`, `reka-edge-2603`). When several lab files list the repo, the one every other ID extends wins (`mimo-v2.6-pro` over `mimo-v2.6-pro-ultraspeed`); otherwise nothing matches.
- Models missing from the router are kept for manual review (`deleteMissing: false`).

## Kimchi Notes

- Public source: `GET https://api.cast.ai/ai-optimizer/v1beta/model-prices`; no credential. This is the published Kimchi model billing/catalog endpoint, not the authenticated gateway routing table. The host is `api.cast.ai` because Kimchi uses CAST AI's inference catalog; prices converted per-token to per-million.
- Lifecycle, prices, limits (capped at lab maxima), tool/reasoning support and image input kinds come from the feed. Output limits are not expanded above a lab maximum. A billed cached-input price denotes implicit caching; no cache-kind evidence beyond that is claimed.
- Every served model resolves through an explicit `base_model` map. Unknown rows are surfaced for manual metadata. Feed absence and new IDs never delete or automatically create a catalog entry.
- Chat Completions checks on 2026-11-25 covered `reasoning_effort` (Gemma toggle `reasoning_effort = "none"`) plus MiniMax's `thinking.type = "disabled"`. Side channels (`reasoning_content`/`reasoning_tokens`) distinguish enabled from disabled. Retired aliases retain inherited controls without invented off defaults; three now serve replacement aliases.
- DeepSeek and GLM rows set `top_k = false` because the labs' own Chat Completions APIs take no top_k (https://api-docs.deepseek.com/api/create-chat-completion, https://docs.z.ai/api-reference/llm/chat-completion), matching the first-party entries; every other row inherits `top_k` from its lab file. Tools/update semantics and cache TTL remain unasserted. Billed cache reads use `implicit = true`.
- Deprecated rows get the feed's deprecation time, shutdown time and replacement in their header.
- The checked-in fixture proves clean generation, idempotence, malformed/truncated-feed rejection and preservation of authored status/protocol/cost details. Unexpected reasoner mappings fail closed rather than publishing no-control.

## Prime Inference Notes

- Run with `bun models:sync prime` or `bun prime:sync`. Registration enables the hourly provider-specific workflow; no API key or new workflow secret is required.
- Source: the public `https://api.pinference.ai/api/v1/models` endpoint. Pricing is already USD per million tokens. Context/output limits, supported parameters, modalities and published effort levels are API-authoritative.
- Public tool-capable text models use existing lab metadata through `base_model`; lab facts and release dates are inherited. Published route names override the base name when different, so variants remain distinguishable. Generated TOMLs remain the inputs to the published catalog. They can be rebuilt from the API without an existing Prime model list.
- Sparse metadata, unresolved lab identities and missing or unknown reasoning controls are reported for manual follow-up. Existing files for those still-listed IDs are retained; no placeholder controls or lab facts are invented, and the sync does not automatically open issues for sparse upstream rows.
- Models absent from the API or explicitly lacking tool/text support are removed. Empty, malformed and duplicate-ID inventories fail before writes. Internal/frontier namespaces, deployment-qualified IDs and uppercase namespaces are excluded; exact wire IDs are preserved on case-insensitive filesystems.
- Cache prices are omitted when unavailable, including removal of stale cache rates. Unpublished input-token limits are omitted; generic `file` input does not imply PDF support. Reasoning options use the published per-model `reasoning_effort` values, including `none` when advertised.

## EmpirioLabs Notes

EmpirioLabs is implemented in `packages/core/src/sync/providers/empiriolabs.ts`.

- Source endpoint: the public `https://api.empiriolabs.ai/v1/models`. Only `category = "text"` models without a `:` lane suffix are synced.
- The sync keeps existing lab links and checks the lab weights index for a matching `hugging_face_id` before trying filename variants. Unresolved text IDs go to the shared missing-model issue workflow.
- `document` and `file` inputs include PDF. A positive `pricing.request` with zero token rates means flat per-request billing. Skip those models without opening missing-model issues until CostV2 has a per-request unit. If a listed model switches to request-only billing, the sync intentionally removes its provider file even while the model is still served. Keeping the old token price would misquote it. The sync report names the excluded IDs. When token pricing returns, ordinary matching can recreate the listing.
- Sampling controls follow the parameters supported by the provider. A batch flag with a positive discount supplies a text multiplier. Full-price batch support has no multiplier. Only publish cache read prices when the catalog lists a cache feature or a dedicated implicit cache read or cached input row.
- Prices, limits, modalities, `supported_parameters` reasoning controls (`enable_thinking`, `reasoning_effort`, `thinking_budget`) and display names come from the catalog. Effort lists are sorted low to high.
- `structured_output` is `"json_schema"`, `"json_object"` or `"none"` (https://docs.empiriolabs.ai/compatibility.md); `"none"` syncs as false.
- `deprecated = true` sets `status = "deprecated"`; otherwise an existing status is kept. A new ID ending in `-preview` defaults to `beta`.
- A `cache` or `prompt_cache` feature sets `capabilities.cache = { implicit = true }` in v2 files that have no cache kinds yet. Authored `implicit` / `explicit` details are kept.
- `base_model` files never carry model facts (dates, `family`, `knowledge`, `open_weights`); they come from the lab. Only standalone files keep them.

## Keln Notes

- Run with `bun models:sync keln` or `bun keln:sync`. Registration enables the hourly provider-specific workflow; no API key or new workflow secret is required.
- Source: the public `https://api.keln.ai/v1/models` endpoint (OpenRouter's shape). Prices are USD per token as decimal strings and convert exactly to USD per million tokens. `context_length`, `input_modalities` and the per-model `reasoning` object are API-authoritative.
- Model IDs use the Hugging Face organisation; `deepseek-ai/` and `minimaxai/` map to the `deepseek` and `minimax` metadata labs, every other prefix resolves as published. Lab facts, release dates and output limits are inherited via `base_model`.
- Reasoning options come from the published `reasoning` object: `supported_efforts` becomes an effort option (with `none` when thinking can be switched off), an on/off-only model gets a toggle, and an always-on model with no published levels gets `[]`. Each file's header names the wire field.
- Only rows whose `output_modalities` include `text` sync. Keln also lists decision-output models (e.g. `cloudflare/clef`); they cannot serve chat, so they are filtered out at parse time and their files are removed like retired models.
- Rows without a lab base or published controls are reported and keep their files; models absent from the API are removed. Empty, malformed and duplicate-ID inventories fail before writes.

## OrcaRouter Notes

OrcaRouter is implemented in `packages/core/src/sync/providers/orcarouter.ts`.

- Run it with `bun models:sync orcarouter`. Both sources are public; no API key or workflow secret is needed.
- Sources: `https://api.orcarouter.ai/api/v1/models` (the served catalog in OpenRouter's shape: USD per token, context tiers as `pricing.overrides`) and `https://api.orcarouter.ai/api/pricing` (`create_cache_ratio`, the cache write price as a ratio of input, and `timed_pricing` peak windows in UTC).
- Only priced rows with text output sync. OrcaRouter's own routers (`orcarouter/*`) list a price of `-1` and image or video generators are skipped; their files stay hand-authored.
- Host namespaces map to labs (`grok/` to `xai`, `kimi/` to `moonshotai`, the rest as published) and resolve through the metadata resolver; rows without a lab file are listed in the notices.
- The sync owns every token price the host lists, exactly as listed: input, output and cache read prices, the cache write price from `/api/pricing`'s ratio, and context tiers (`min_prompt_tokens` is "strictly greater than", written as `gt`). A price or tier the host no longer lists is removed, since the host may change any model's pricing. It also owns time-of-day multipliers and the context when it is more than 5% below the lab's (so 1,000,000 against 1,048,576 stays inherited) and not below the model's own price tiers (a listed 32,768 with a band above 128,000 is reported and the lab's context kept). Per-token prices are rounded to 6 decimals, as the host's strings carry float noise.
- Kept from the file: reasoning controls, `structured_output`, API tables, name, family, `status`, `experimental` modes, service-tier multipliers, audio prices, and output caps (the host's `max_completion_tokens` is often a rounded share of the context).
- A new non-reasoning model is created as a `base_model` overlay (with `v2_only` when its lab file has it).
- New OrcaRouter IDs ending in `-preview` are not created (a scoped decision from the #15001 review, not a catalog-wide rule); they are listed in the notices. Preview files already authored for OrcaRouter keep syncing.
- A new reasoning model is created from the catalog's per-model `reasoning` object, OrcaRouter's statement of what its Chat Completions endpoint does: `mandatory` (nothing turns thinking off), `supported_efforts` (`reasoning_effort` values that change something; `none` turns thinking off), `toggle_field` (the request field that turns thinking on and off when `none` doesn't; written to the header as the toggle's wire path) and `reasoning_field` (`reasoning_content` or `reasoning_details`). A switchable model with neither `none` nor a `toggle_field`, or a model without the object, is not created and opens a missing-model issue for researched controls: `supported_parameters` lists `reasoning_effort` on every reasoner, and the host's earlier model in a family often takes other levels. Existing files keep their authored controls.
- The object is checked per model: a missing, partial or differently shaped object (an unknown effort value, no `mandatory`) leaves that model to the missing-model path and never fails the run. `orcarouter` is not in the reasoning auto-merge allowlist, so a sync PR that creates reasoning models waits for review.
- Models absent from the public list are kept (`deleteMissing: false`): it omits some served models, including the routers. Truncated (fewer than 20 rows), duplicate and malformed lists fail before writing.

## RuAPI Notes

RuAPI is implemented in `packages/core/src/sync/providers/ruapi.ts`.

- Run it with `bun models:sync ruapi`. The source is public; no API key or workflow secret is needed.
- Source: `https://www.ruapi.ai/api/catalog/models`, RuAPI's own catalog of the text models it sells, in OpenRouter's shape: standard prices in USD per token (the rate https://www.ruapi.ai/pricing shows, which the page rounds for display), context tiers as `pricing.overrides` (`min_prompt_tokens` is "strictly greater than", written as `gt`), the APIs each model is served on, an optional `lab_model` where the ID alone doesn't resolve, a `deprecation_date` when the lab has announced a retirement, and `retired`, the IDs RuAPI no longer sells. Image, video and embedding models are not in it.
- The sync owns the prices: input, output, cache read, the cache write (keyed by TTL, `5m` and `1h`, in files served over the Messages API; elsewhere listed only when it costs more than input) and the context tiers. An existing file keeps everything else (reasoning controls, `structured_output`, cache, API tables, name, header) and gets `status = "deprecated"` once the lab deprecates the model: a `deprecation_date` in the catalog, or `status = "deprecated"` in the lab's own file (`providers/<lab>/models/<id>.toml`). A new model the lab retires within 60 days is not created.
- A new Claude model is served over the native Anthropic Messages API, as RuAPI's existing Claude files are. RuAPI forwards `thinking`, `output_config` and `cache_control`, adjusting settings Anthropic would reject for the model (the thinking form, sampling parameters), so the reasoning controls and toggle wire path are copied from Anthropic's own file (`providers/anthropic/models/<id>.toml`); a model whose toggle values that file doesn't state is not created. RuAPI may drop `service_tier`, `speed` and `inference_geo` and may add 5-minute `cache_control` breakpoints (to a request with none, or after the last one when that is far from the end), which the generated header states.
- A new reasoning model on Chat Completions is created from the catalog's per-model `reasoning` object, as for OrcaRouter: `mandatory`, `supported_efforts` (`reasoning_effort` values that change something; `none` turns thinking off), `toggle_field`, `reasoning_field`, and a `note` written to the header. A model without the object, or with one that leaves the controls open (switchable without saying how, or always on without its effort levels), is not created and is listed in the notices (`trackMissingModels: false`, so no issue is opened). New `-preview` IDs are not created. A `max_tokens_field` the lab's own file sets is copied, since RuAPI forwards the field unchanged.
- Models absent from the catalog are kept (`deleteMissing: false`), since a model whose routes are briefly all down drops out of it; IDs the catalog lists as `retired` are removed.
- Price updates merge automatically, so these checks guard them:
  - A catalog whose `generated_at` is more than 24 hours old fails the sync (RuAPI serves a stale copy for at most six hours, then 503).
  - Changed prices are compared with the same prices on the lab's own API (`providers/<lab>/models/<id>.toml`; without a priced file there, the lab provider's live files whose `base_model` is that model, if they agree): input and output must be 0.8–1.6 times the lab's, cache prices 0.5–3 times. Context tiers one token apart (`gt N` here, `gte N` there) count as the same tier, and a plain cache write compares with the lab's shortest-TTL write. An existing file outside that keeps its prices and the PR lists it in the notices; a new model outside it is not created. Unchanged prices aren't compared, so a lab that reprices first doesn't hold up the sync. A lab whose list price changes by time of day (DeepSeek's peak hours) has no single price to compare with.
  - A catalog that changes the price structure (a tier, threshold or cache price appearing or disappearing) of more than 10 existing models (or of more than half of them), or moves any of their prices by more than 10%, fails the sync instead of publishing, unless those models are all one lab's, only moved prices and stay within the bands above (a lab repricing its line). After a deliberate change of another kind, run `RUAPI_SYNC_ALLOW_REPRICE=1 bun models:sync ruapi` once and open the PR by hand; later scheduled runs sync as usual.
  - Truncated (fewer than 20 rows), duplicate and malformed catalogs fail before writing; a row with an unknown API name keeps its known ones.

## Infer Notes

- Run with `bun models:sync infer` or `bun infer:sync`. Registration enables the scheduled provider-specific workflow; no API key or new workflow secret is required.
- Source: the public `https://infer.flow7.org/api/public/catalog`. Each model lists its routes as tiers (`low-cost`, `balanced`, `stable`, `official`), and a tier's `selector` (`infer/gpt-6-astra:low-cost`) is the file id under `providers/infer/models`. Prices are already USD per 1M tokens. A cache price of `0` means none is quoted, so it is left out rather than written as free.
- A text model gets a `:low-cost` file when its Low cost tier:
  - is operational and supports Responses, tools and streaming
  - has positive input and output token rates without an additional per-request charge
  - is priced below the lab's own list price on both input and output (`market.discounts.input_percent` and `output_percent` above 0);
  - has a lab model to base the file on. The lab comes from the id's prefix (`claude-`, `gpt-`, `grok-` and `gemini-` for `anthropic`, `openai`, `xai` and `google`), and both `models/<lab>/<model>.toml` and the lab's own `providers/<lab>/models/<model>.toml` must exist.
- The new file overrides the lab model:
  - a "(Low cost)" name suffix;
  - text-only input and output, since these routes take no image or file input;
  - `structured_output` as the route reports it;
  - the lab entry's reasoning controls, default effort included.
- Effort levels go on the Responses `reasoning.effort` and a token budget on `reasoning.max_tokens`, as Infer documents (https://infer.flow7.org/docs); a budget file's header names the field. A lab entry with a thinking toggle isn't copied, since Infer documents no field that switches thinking on or off. Those routes, and routes without a lab file, are reported for hand authoring.
- `:official` files are added by hand, and the sync only prices them.
- A file whose route quotes a cache-read price gets `capabilities.cache = { implicit = true }` through `v2Set`, as in the CrossModel sync. Infer meters cache reads without any cache control from the client ("Prompt cache reads and writes are first-class metered usage", https://infer.flow7.org/docs). A file's own cache kinds are kept, and the sync's own value goes once the route quotes no cache-read price.
- Generated headers for OpenAI GPT-5 and later say why `freeform` is left out, as AGENTS.md asks: Infer's docs say custom tools the client runs pass through, but no paid probe has checked that a grammar is enforced.
- The catalog owns prices and limits:
  - A published limit below the lab's goes in the file: the route's own, else the model's (the lowest across its routes).
  - One at or above the lab's leaves the lab's, and a file keeps its own limit while the catalog publishes none.
  - Output is capped at the context, and the lab's `limit.input` is omitted (`base_model_omit`) when it would exceed the context.
  - Names, modalities, reasoning controls, APIs and header comments stay as each file has them.
- An existing Low cost file keeps its prices synced when the catalog stops showing it below list, and the report names it.
- Nothing is removed (`deleteMissing: false`). The catalog lists only routes passing Infer's health checks at that moment, so a route or model missing from it is kept and named in the report. A person removes it once Infer has stopped serving it.
- The sync rejects empty or non-live catalogs, unexpected currency or units, duplicate slugs and selectors that do not match their tier. It expects USD per million tokens.

## OpenRouter Notes

OpenRouter is implemented in `packages/core/src/sync/providers/openrouter.ts`.

- Source endpoint: `https://openrouter.ai/api/v1/models`.
- Optional auth: `OPENROUTER_API_KEY`. A keyed model list leaves out models the account's provider and data-policy settings hide, so with a key both model lists are also fetched without it. Rows the keyed list has are used as they are; rows only the unkeyed list has are added, each reported as found only without the key.
- A chat model only the unkeyed list has — or, when running without `OPENROUTER_API_KEY`, any checkable chat candidate without a local catalog file yet — whose endpoints page (`/api/v1/models/<id>/endpoints`) lists none is skipped and reported: the unkeyed list also shows BYOK-only and restricted routes. When every checked candidate has zero endpoints, up to three served models outside the checked set (keyed rows, or existing local files when unkeyed) are verified as controls. Rolling aliases (`~`), `openrouter/*` routers and routes priced -1 are not checked.
- Model IDs map directly to TOML paths under `providers/openrouter/models`.
- API prices are per-token strings and are converted to per-1M-token numbers.
- `structured_output` comes from `supported_parameters.includes("structured_outputs")` only.
- Existing `status`, `interleaved`, `knowledge`, `limit.input`, and `cost.tiers` may be preserved when OpenRouter is not authoritative enough for those fields.
- A catalog `expiration_date` sets `status = "deprecated"` (new files also get the date in their header, and existing expiration-date header lines update in place); an explicit `expiration_date: null` clears `status = "deprecated"` and strips the sync-generated `# Deprecated: GET /api/v1/models lists expiration_date ...` header line while preserving other hand-set statuses (such as `beta`) and leaving omitted dates (`undefined`) untouched. When a model's reasoning metadata no longer exposes a toggle, the sync-generated `# Toggle:` header block is stripped as well.
- Chat models that also output video (Gemini Omni) get `cost.video.output` per second from the video catalog (`/api/v1/videos/models`), like video-only models.
- Canonical OpenRouter model IDs should emit `base_model` references to model metadata when a matching `models/` entry exists. `:free` and `:tee` routes link to their lab model (`z-ai/glm-5.3-flash:tee` → `zhipuai/glm-5.3-flash`) and keep their own name and price.
- A file that gains a `base_model` drops its own `type`, `[modalities]`, `tools` and `reasoning` where the synced values match the lab's (they're copies from the standalone file).
- `~` routers' free routes (`~recursive/flint-latest:free`) get no new file, with a notice; existing files still update. Other free routes are synced as usual.
- A new media model with no lab file gets a missing-model issue instead of a standalone file; an existing file keeps updating.
- Batch API prices: the catalog lists each model the Batch API serves again as `<id>:batch` (https://openrouter.ai/docs/guides/features/batch-api). The variant gets no file of its own; its prices become the base model's `capabilities.batch = true` and one `[[cost.multipliers]]` with `when = { batch = { equals = true } }`, whose factor is each batch price over the base price (`{ text = 0.5 }`, nested where ratios differ, e.g. Gemini cache writes at 1). Text, embedding and transcription models are folded in; other media models' variants are reported. See the batch notes below.

## Batch Variant Notes

OpenRouter (`<id>:batch`) and Vercel AI Gateway (`<id>-batch`) list batch prices as separate model variants. Both syncs fold them in with `packages/core/src/sync/batch.ts`:

- A variant is paired with the base model of the same ID in the same response. One without a base model is skipped with a notice.
- Every token price the sync writes (input, output, cache read and write per TTL, reasoning, and on OpenRouter image and audio), OpenRouter transcription per-second audio prices (`audio.input`), and on Vercel an image model's per-image price (`image.output`, with its size and quality prices), gets ratio = batch price / base price, at the fewest decimals from 4 that reproduce the batch price at the 6 decimals prices are rounded to. Prices sharing one ratio collapse into it (`{ text = 0.5 }`); the factor names sections, never a plain number, so web search keeps its price.
- A multiplier applies after context tiers and time windows, so every tier must give the same ratio as the base price.
- The variant's data is skipped, with a notice, when a price is listed on one side only, a free base price is priced in batch, a batch price is above the base price, a tier's ratio differs, or a non-token price (web search, per-request fee) listed on both sides differs. A new file doesn't inherit batch data from its predecessor. On Vercel an existing file keeps its batch data when skipped; on OpenRouter an existing file keeps its batch data only when the variant is unavailable or its stored multiplier still reproduces live `:batch` prices on every field priced on both sides — otherwise `capabilities.batch` and the stale batch multiplier are dropped.
- The syncs own `capabilities.batch` and the `when = { batch = { equals = true } }` multiplier on these providers: a model whose variant disappears (or, on OpenRouter, whose stored multiplier drifts from live `:batch` prices) loses both, and other multipliers are kept. Batch data is v2-only; v1 output doesn't change.

## Kilo Gateway Notes

Kilo Gateway is implemented in `packages/core/src/sync/providers/kilo.ts`.

- Source endpoint: `https://api.kilo.ai/api/gateway/models`.
- Optional auth: `KILO_API_KEY`.
- Model IDs map directly to TOML paths under `providers/kilo/models`.
- API prices are per-token strings and are converted to per-1M-token numbers.
- `structured_output` comes from `supported_parameters.includes("structured_outputs")` only.
- Existing `status`, `interleaved`, `knowledge`, `limit.input`, and `cost.tiers` may be preserved when Kilo is not authoritative enough for those fields.
- Canonical Kilo model IDs should emit `base_model` references to model metadata when a matching `models/` entry exists.
- `reasoning_options` is derived from `opencode.variants` when present.

## Merge Gateway Notes

Merge Gateway is implemented in `packages/core/src/sync/providers/merge-gateway.ts`.

- Source endpoint: `https://api-gateway.merge.dev/v1/models`.
- Required auth: `MERGE_GATEWAY_API_KEY`.
- The sync follows `next_cursor` until every page has been fetched.
- The canonical provider's available vendor route supplies pricing, limits, and capabilities. When it is unavailable, the sync matches Gateway's default resolver by selecting the active route with the lowest combined input and output price; the API's CMS-priority order breaks ties.
- Canonical model IDs emit `base_model` references to model metadata when a matching `models/` entry exists.
- Local models missing from the response are retained because API-key policy can affect catalog visibility.
- `pricing.long_context` becomes a context tier; a null long-context rate keeps the base rate.
- Routes whose `pricing.unit` isn't `per_token` (per second, image or character) report 0 per-token prices, so the sync writes no token price for them and the file's own unit price (e.g. `cost.audio.input` with `unit = "second"`) is kept by hand.
- Effort values are written low to high. New files with a reasoning toggle get the `thinking.type` wire-path header.
- `capabilities.cache` and the mid-conversation flags are hand-authored (see `providers/merge-gateway/provider.toml`); the catalog doesn't list a route's caching family.

## Cloudflare Workers AI Notes

Cloudflare Workers AI is implemented in `packages/core/src/sync/providers/cloudflare-workers-ai.ts`.

- First page: `https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_WORKERS_AI_SYNC_ACCOUNT_ID/ai/models/search?format=openrouter&include_deprecated=true&per_page=1000&page=1`.
- Required auth: `CLOUDFLARE_WORKERS_AI_SYNC_ACCOUNT_ID` and `CLOUDFLARE_WORKERS_AI_SYNC_API_TOKEN`.
- Use a dedicated token scoped to Workers AI read access so sync automation does not share deploy credentials.
- The endpoint is parsed as Cloudflare's OpenRouter-like Workers AI metadata.
- Model IDs map directly to TOML paths under `providers/cloudflare-workers-ai/models`.
- Search exposes Cloudflare's planned deprecation date as `deprecation_date` (`YYYY-MM-DD`). Sync sets `status = "deprecated"` on or after that UTC date. A future date clears an early deprecation and preserves alpha or beta status. An absent or invalid date leaves the file's status alone.
- [Workers AI Model Search](https://developers.cloudflare.com/api/ai/models/methods/list/) includes models for up to three months after deprecation with `include_deprecated=true`. This lets sync catch up on missed dates without recreating removed models.
- This target only manages Workers AI; the separate Cloudflare AI Gateway target handles proxied third-party models.

## Cloudflare AI Gateway Notes

- Cloudflare AI Gateway is implemented in `packages/core/src/sync/providers/cloudflare-ai-gateway.ts`.
- Source endpoints: `GET /accounts/{id}/ai/catalog/models` for model availability, context limits, and pricing, plus `GET /accounts/{id}/ai/catalog/models/{model}/schema` for reasoning controls exposed by compatible schemas.
- Required auth: `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, or the production-token aliases documented in the provider README for local runs. The hourly workflow uses the canonical secret names.
- The sync manages proxied third-party models. Text-generation rows become normal model files. `Text-to-Speech`, `Automatic Speech Recognition`, image (`Text-to-Image`, `Image-to-Image`) and video (`Text-to-Video`, `Image-to-Video`, `video-to-video`) rows become v2-only files (`v2_only = true`) on the REST API's `POST /ai/run` route, with per-character, per-minute, per-image, per-megapixel, per-second or per-token costs. Music generation, image-to-document and `websocket` rows are left out on purpose, and image/video ids without a lab file stay in `skip`. Workers AI `@cf/...` models remain under `providers/cloudflare-workers-ai`.
- `providers/cloudflare-ai-gateway/curation.toml` supplies base-model mappings, live-tested reasoning controls, structured-output support, limit overrides, and intentional skips that the catalog cannot express authoritatively.
- New catalog entries without canonical lab metadata or required reasoning controls fail closed instead of generating incomplete TOMLs.
- New catalog entries with no lab file and no curated `base_model` are not created and open missing-model issues. IDs in curation's `skip` list are deliberate and never open issues.

## Google Notes

Google is implemented in `packages/core/src/sync/providers/google.ts`.

- Source endpoint: `https://generativelanguage.googleapis.com/v1beta/models`.
- Required auth: `GOOGLE_API_KEY`, `GEMINI_API_KEY`, or `GOOGLE_GENERATIVE_AI_API_KEY`.
- Model IDs are derived from the `models/{model}` resource names.
- The API is authoritative for display names, temperature metadata, and the `thinking` flag when present. Token limits normally come from the API, except Gemini 2.5 Computer Use, Gemini 3 Pro Image, and two Gemini 3.1 Flash Image variants whose model-specific cards document different limits.
- Local Google models missing from the API response are removed.
- New Google API models are not created automatically (`skipCreates`) and do not open missing-model issues because the endpoint is not lifecycle-authoritative.
- Missing-model tracking is limited to recognizable public model families; opaque API codenames such as `ajax`, `perseus`, and `thorin` are ignored.

## GitHub Copilot Notes

GitHub Copilot is implemented in `packages/core/src/sync/providers/github-copilot.ts`.

- Sources: `https://raw.githubusercontent.com/github/docs/main/data/tables/copilot/models-and-pricing.yml` and `https://raw.githubusercontent.com/github/docs/main/data/tables/copilot/model-deprecation-history.yml` (the retirement table)
- The YML contains only token rates, so the sync only updates `[cost]`: `input`, `cached_input` (as `cache_read`), `cache_write`, `output`, and long-context rows as `cost.tiers`.
- Display names are converted to file IDs, with minimal special case logic to match existing model entries.
- Unmatched rows open missing-model issues, and local entries missing from the pricing table are kept.
- Models in the retirement table are removed once their retirement date passes, even if a pricing row remains; before that date they keep their authored status (not marked `deprecated` early) and emit a sync notice. A model scheduled for retirement that GitHub still prices, with no local file, is still reported as missing. Models GitHub keeps for annual-plan subscribers (Sonnet 4.6, Opus 4.8, Haiku 4.5) are listed in `ANNUAL_PLAN_MODELS` and stay. `IGNORED_ROWS` holds pricing rows that aren't models of their own (such as the Opus 4.8 fast-mode row) and stale pricing rows for models confirmed retired in the GitHub changelog and removed manually when `model-deprecation-history.yml` omits them (currently `grok-4.5`, retired 2026-10-19; drop the entry once `github/docs` records the retirement or removes the stale row).

## Novita AI Notes

- Source: `https://api.novita.ai/openai/v1/models`.
- CI key: `NOVITA_AI_API_KEY`; locally `NOVITA_AI_MODELS_DEV_KEY` takes precedence when set.
- Sync existing chat models' input/output/cache prices, context/output limits, and context pricing tiers only. Preserve curated capabilities, reasoning controls, dates, descriptions, optional pricing, and leading wire/source comments.
- Decimal `price_per_m_decimal` fields are USD/MTok; legacy integer fields are scaled by 10,000.
- New eligible models use the existing missing-model issue-fixer pipeline, which opens separate PRs without enabling auto-merge. The update-only sync PRs use the normal auto-merge policy; no provider-specific exception is needed.
- Never delete entries absent from the account-scoped inventory. In particular, the list omits working embedding/reranking routes. These remain hand-authored.
- Skip deferred Sao10K routes, known unadvertised/development aliases, non-chat rows, zero-limit placeholders, and unpriced rows.

## Mistral Notes

Mistral is implemented in `packages/core/src/sync/providers/mistral.ts`.

- Run it with `bun models:sync mistral` or `bun mistral:sync`.
- Source endpoint: `https://api.mistral.ai/v1/models`; required auth: `MISTRAL_API_KEY`.
- Every alias is listed as its own row, so existing alias TOMLs such as `mistral-small-latest` are updated from the model the alias currently resolves to.
- The API is authoritative for the served context window (`max_context_length`), tool calling, reasoning support, image and audio input, and deprecation. The served context can be smaller than the documented one; Mistral Large 4 serves 524,288 tokens although its model card advertises 1M.
- `deprecation` is incomplete: the API still serves some models Mistral's docs list as deprecated with `deprecation: null`. Those IDs are pinned in `DEPRECATED_IDS` in `mistral.ts` so the sync keeps them deprecated instead of clearing an authored `status`. Models absent from `/v1/models` are never touched, so mark them deprecated in their TOML.
- Pricing, output limits, reasoning controls, dates, and other metadata stay hand-authored because the endpoint does not expose them.
- Reasoning controls are checked, not written. For each reasoning model the sync sends one chat request with `reasoning_effort: "minimal"` and `max_tokens: 1`; Mistral's rejection lists the accepted values. If they differ from the authored `effort` values, the model's file is left unchanged and a missing-model issue is opened with the diagnostic. This catches aliases that move to a model with different controls. Accepted values can include aliases (Mistral silently accepts `minimal` on `zai-glm-5-2`), so a probe that succeeds or returns an unrecognized message is treated as unknown and skips the check rather than writing guessed values.
- A model that newly reports reasoning without authored `capabilities.reasoning` controls also fails closed with a missing-model issue.
- Ordinary auto-merge rules apply: context, tool-calling, and modality updates can auto-merge, while any change to reasoning metadata still requires manual review because Mistral is not a reviewed reasoning provider.
- Embedding, OCR, moderation, transcription, and TTS rows carry no chat metadata; their existing TOMLs are kept unchanged except for API tables.
- API tables follow the capabilities: `completion_fim` adds `[api.fim]` (`/v1/fim/completions`), `moderation` adds `[api.moderations]` and `ocr` adds `[api.ocr]`, each with `aisdk = "none"` and `opencodeai = "none"`. They come after the file's first table, which v1 reads and the sync leaves alone; a file with none starts with Chat Completions, or with the model's only API.
- New chat models are not created automatically (`skipCreates`) and do not open missing-model issues (`trackMissingModels: false`) because `/v1/models` is workspace-scoped; skipped canonical IDs (rows whose `id` equals `name`) are reported by count only. Reasoning-control drift on existing local files still opens a missing-model issue.
- Local models absent from the response are retained (`deleteMissing: false`) because the listing is scoped to the key's workspace and drops retired models.

## xAI Notes

xAI is implemented in `packages/core/src/sync/providers/xai.ts`.

- Source endpoints: `https://api.x.ai/v1/language-models`, `https://api.x.ai/v1/image-generation-models`, and `https://api.x.ai/v1/video-generation-models`.
- Required auth: `XAI_API_KEY`.
- The richer typed endpoints provide model IDs, creation timestamps, modalities, pricing for language models, and prompt/input limits where available.
- Existing xAI models are updated from API-authoritative fields while local metadata is preserved for fields the API does not expose, especially output token limits and some feature/capability flags.
- New xAI API models are not created automatically (`skipCreates`) and do not open missing-model issues (`trackMissingModels: false`) because the authenticated endpoints are scoped to the API key's team/account; skipped canonical IDs are reported by count only. Alias IDs are skipped silently and never counted as missing.

## Tinfoil Notes

- Tinfoil is implemented in `packages/core/src/sync/providers/tinfoil.ts`.
- Source endpoint: `https://inference.tinfoil.sh/v1/models`.
- No authentication is required; the catalog is public.
- Existing Tinfoil models are updated from API-authoritative input, output, cached-input pricing, context windows, reasoning capability, and catalog availability.
- Provider-specific metadata that the endpoint does not expose, including exact modalities, output limits, reasoning controls, and lifecycle status, remains hand-authored.
- Reasoning controls are preserved for reasoners and removed when the API reports `reasoning: false`. A reasoner without authored controls fails sync for manual review rather than inventing an empty control set.
- New token-priced chat, safety, and embedding models are not created automatically (`skipCreates`); each missing ID opens a deduped GitHub issue for hand-authored metadata.
- Per-request tool, TTS, transcription, realtime, and document-processing services are ignored because their pricing cannot be represented by the token-cost schema.

## Thinking Machines Notes

- Thinking Machines (Tinker) is implemented in `packages/core/src/sync/providers/thinkingmachines.ts`. Run it with `bun models:sync thinkingmachines` or `bun thinkingmachines:sync`.
- Sources: `https://tinker-docs.thinkingmachines.ai/tinker/models.json` (base and PEFT models) and `https://tinker-docs.thinkingmachines.ai/tinker/serverless.json` (serverless `:sampling-nvfp4` deployments), the data behind the tables on https://tinker-docs.thinkingmachines.ai/tinker/models/. No authentication is required. The Tinker API's `/v1/models` needs a key and has no prices or limits.
- Existing models are updated from `prefill`, `cached_prefill` and `sample` (or `input`, `cached_input` and `output`), already USD per 1M tokens, and from `context` (`64K` = 65,536). Training prices are ignored. Listed prices are the current ones, including limited-time discounts (`note`); the `original_*` prices are not published.
- `context` is the training context. Rows that sample past it name the sampling window, e.g. "Inkling 2 Mini (64K train / 1M sample)", and the sync uses that.
- A `retirement_date` (`YYYY-MM-DD`) on a row of either table sets `status = "deprecated"` on or after that UTC date. A future date is an announced retirement: the status is left alone (including alpha or beta) and the model is reported with its date as a notice. Without a date, an existing status is kept, including a hand-set `deprecated`. The sync doesn't rewrite headers, so the retirement date goes in the file header by hand.
- Output limits, reasoning controls, input formats and the base model stay hand-authored. The tables' `type` (e.g. "Vision") is not used: only Inkling models accept images through the inference APIs.
- New IDs are not created (`skipCreates`) and open deduped missing-model issues. Files missing from both tables are reported, not deleted (`deleteMissing: false`), since the tables are docs pages rather than a lifecycle API. Malformed prices, an empty models table and duplicate IDs fail the run before writing.

## Together AI Notes

- Together AI is implemented in `packages/core/src/sync/providers/togetherai.ts`. Run it with `bun models:sync togetherai` or `bun togetherai:sync`.
- Sources: `GET https://api.together.xyz/v1/models` (needs `TOGETHER_API_KEY`), the serverless model list `https://docs.together.ai/docs/serverless-models.md` and the deprecations page `https://docs.together.ai/docs/deprecations.md`.
- `/v1/models` is the source for prices: `pricing.input`, `pricing.output` and `pricing.cached_input` (USD per 1M tokens, rounded to six decimals), and `context_length` (0 or null keeps the file's). A model without `cached_input` loses its cache read price. A cached-input price adds `cache = { implicit = true }` and `prompt_cache_key = true` to a file with no cache yet; authored cache details are kept. The docs table's prices can lag (it showed Qwen4 Max at $1.425 while the API and https://www.together.ai/pricing had $1.50), so they're never read.
- `/v1/models` can't say which models are serverless: it also lists dedicated-only and retired models, many still priced. Only `type = "chat"` rows in the docs' "Chat models" table are synced. A model that leaves the table is removed, unless the "Scheduled deprecations" table lists it: then it keeps its file with `status = "deprecated"` while `/v1/models` still lists it. A model that leaves the scheduled table loses `deprecated`. A model in the docs but not in `/v1/models` keeps its file unchanged.
- Both docs tables must parse (the chat table with at least 10 rows), and `/v1/models` must be non-empty without duplicate IDs, or the run fails before writing.
- New models are created as `base_model` overlays carrying the price, context, `structured_output` from the docs' "Structured outputs" column, and `tools = false` when "Function calling" says no. Hugging Face organisations map to lab directories in `LAB_PREFIXES`. A model without a lab file opens a missing-model issue. A reasoning model is never created: neither source states how a route turns reasoning on, off or up, so it opens an issue for its controls to be probed and authored.
- Reasoning controls, modalities (exact MIME types), tools, `structured_output`, mid-conversation flags, limits other than context, display names and header comments are hand-authored and kept.
- Image, video, audio, transcription, embedding, rerank and base (`language`, `code`) rows are ignored. `/v1/models` labels their types clearly, but their prices are estimates or free text (`example_price`, "0.006 - 0.165 per image"), and the catalog has no Together media models.

## TrustedRouter Notes

- TrustedRouter is implemented in `packages/core/src/sync/providers/trustedrouter.ts`.
- Source endpoint: the public `https://api.trustedrouter.com/v1/models`; no authentication. It uses OpenRouter's model IDs and list shape plus a `trustedrouter` object, so entries are built with the OpenRouter builder and resolve the same lab bases (falling back to the `base_model` of OpenRouter's file for the same ID).
- Only public, priced, tool-capable text chat rows are synced. Rows marked `internal_only`, `configuration_hidden` or `synthetic_monitor` are ignored. Fine-tunes follow the same rules as other models and require their own matching lab metadata. A public, tool-capable text row that is listed without a context length or token prices is missing metadata, not retired: an existing file is kept as written and no file is created from it. Every such row is listed in the notices, with or without a file. An empty or duplicate-ID catalog, or one under 300 rows (the live catalog lists about 1,000), fails the run before writing, so a truncated response cannot stage a mass deletion.
- New models are created as `base_model` overlays carrying TrustedRouter's prices (including cache read/write), context, and reasoning controls. A model with no lab file to inherit from is skipped and listed in the notices. If a file already exists for such a row (a standalone file for a host-only model), the skip is not a retirement: `missingModelID` returns the ID, so the file is kept as written and one deduped missing-model issue asks for the lab metadata. A lab-less row with no file opens no issue (the catalog lists several hundred). Every other skip is intentional and deletes an existing file: a row the catalog stops listing, or one that is no longer a public, tool-capable text chat row. They are chat models, so like other relays' chat models they publish to the v1 API (`api.json`), with `v2_only` when the lab file has it (the flag is carried into the provider file). The flag is only added: if the lab file later drops it, the provider file stays `v2_only` until a maintainer removes it, since adding a model to v1 needs approval.
- A chat row that also carries a `trustedrouter.media` block naming the `/v1/images` endpoint (today only `google/gemini-nano-banana-3`) gets `[api.chat-completions]` plus `[api.images]` (`path = "/images"`: TrustedRouter posts image requests to `{api}/images`) and a per-image `[cost.image.output]` (`unit = "image"`) from the block's `pricing.routes`. The route is the row's own `trustedrouter.provider` when listed, else the only route listed; with several routes and none named by the row, no image price is written. The base price is the `output_image` entry without a variant, else the one for the `resolution` parameter's default, else a lone entry when the block states no default (a lone price for another resolution than the default is not a base price). Each other variant is an override keyed on `resolution`, spelled as the parameter's enum spells it (`"2K"`) and written in the enum's order. `cost.text` stays the row's `pricing.prompt` and `pricing.completion`: the block restates the input token price and states no text output price. Another endpoint, a non-USD price, an image price that is not per image, a variant that is not a resolution value or that repeats another or the base (in any letter case), or a block in another shape is left out and listed in the notices; the chat file is still written. A JSON `null` in an optional field reads as absent. When the row drops the block, `[api.images]` and `[cost.image]` are removed, along with the empty `[api.chat-completions]` table written beside it; other API tables are kept. Rows that are not public tool-capable text chat rows (image-only, video, embeddings) stay out of scope, with or without a media block.
- Display names: where the catalog's `name` is an upstream route ID (`@cf/...`, `Qwen/...`) or the bare model ID, the file inherits the lab's name. A trailing serving host ("... on Fireworks") and surrounding spaces are dropped.
- Input and output modalities use the lab file's exact MIME entries for each kind the row lists (`file` is PDF input, as in OpenRouter's shape); a kind the lab does not document is dropped. A row that prices cache reads gets `cache = { implicit = true }`, or `{ explicit = true }` for Anthropic models, in files with no cache kinds yet; authored cache details are kept. When a row stops pricing cache reads, an update in place removes the cache read price, the header's `# Cache:` line and a bare `{ implicit = true }` or `{ explicit = true }` (what the sync writes); a cache table with anything more in it is hand-authored and stays.
- Reasoning controls come from the row's `reasoning` object. When the catalog omits or contradicts the controls and no probe applies, the sync uses controls authored in the provider file (including explicit always-on) and retains its evidence header while refreshing prices, limits and cache. Without those controls it raises a missing-reasoning error. `PROBED_REASONING` holds controls established by live probes of `/v1/chat/completions` where the catalog states nothing or contradicts itself. A probe applies only while the row is unstated or contradictory; once the row states controls, the catalog's values are used. The date and result are written in each file's header. The catalog's `reasoning` object states no budget, so `PROBED_BUDGET` records live probes of `reasoning.max_tokens`: an honored budget publishes `budget = {}` and a refused one gets a header line saying so. A catalog `supports_max_tokens` flag, if one appears, is used instead.
- For an unprobed OpenAI GPT-5+ model, manually author its reasoning controls, verify custom tool formats and cite the evidence in the header. Sync preserves those controls and evidence. Other GPT-5+ entries require a probe in `FREEFORM_REJECTED`, whose custom-tool probes were rejected on Chat Completions; those files leave `freeform` out and cite the probe. The set holds the 21 models probed, `openai/gpt-5-pro` among them; the pro models priced above $20 per million input tokens (`gpt-5.2-pro`, `gpt-5.4-pro`, `gpt-5.5-pro`) were not probed and are not in it.
- `trustedrouter/*` routing aliases are hand-authored. While listed they are kept as written, header included (`keepHeader`); new routes are not created.
- Headers are authoritative (`authoritativeHeaders`) and state each file's reasoning wire fields.

## CoralBricks Notes

- CoralBricks is implemented in `packages/core/src/sync/providers/coralbricks.ts`.
- Source endpoint: the public `https://inference.coralbricks.ai/v1/models` (no API key; the same list a key sees). IDs carry a `coralbricks/` prefix that the sync strips. Prices are USD per 1M tokens as decimal strings.
- Existing models are updated from the list's input, output and cached-input prices, `context_length` and `max_output_tokens`. The list's `pricing.cache_write` is a surcharge on top of the input price (`"0.00"` when writes bill at the input rate), while models.dev's `cache.write` is the full price of a written token, so the sync writes input + surcharge. A `lifecycle.status` of `deprecated` sets `status = "deprecated"`.
- Reasoning controls, `base_model`, modalities, `capabilities.cache` (`implicit`: automatic prefix caching), `[api.*]` tables and comments stay hand-authored.
- Only `type = "chat"` rows sync. The list is the full public catalog, so a model absent from it, listed with `lifecycle.status = "retired"`, or listed with any other `type` is removed silently (`deleteMissing: true`), with no notice or missing-model issue. An empty list, duplicate IDs or an unprefixed ID fail the run before any write, and so does any disagreement with the website catalog (`https://www.coralbricks.ai/api/public/models`, served by a different system) about which chat models exist: a truncated response from either one cannot delete files.
- New IDs are not created (`skipCreates`); each opens a missing-model issue for its reasoning controls and base model.

## Morph Notes

- Morph is implemented in `packages/core/src/sync/providers/morph.ts`.
- Source endpoint: `https://www.morphllm.com/api/models/json?prices=list`, the direct API list rates. The bare URL is Morph's OpenRouter provider feed and carries OpenRouter channel prices, so the sync never reads it.
- No authentication is required; the catalog is public.
- Existing Morph models are updated from the feed's input, cached-input and output prices and its context and output limits.
- Reasoning controls, input MIME types, standby tiers, Messages API support and mid-conversation flags stay hand-authored from live probes.
- New models are not created automatically (`skipCreates`); each missing ID opens a deduped GitHub issue. OpenRouter alias IDs (`morph-dsv4flash-0731`) and entries with `is_ready: false` are skipped silently. Files absent from the feed, such as `auto`, are kept.

## NEAR AI Cloud Notes

- NEAR AI Cloud is implemented in `packages/core/src/sync/providers/nearai.ts`.
- Source endpoint: `https://cloud-api.near.ai/v1/models`.
- No authentication is required; the catalog is public, so the sync needs no repository secret.
- Existing models are updated from API-authoritative input, output and cached-input pricing, and context windows. Nothing else is taken from the endpoint.
- `pricing.input` and `pricing.output` are already dollars per million tokens, while `pricing.input_cache_read` is per token and is scaled. Every published price is rounded because the endpoint returns artifacts such as `1.4000000000000001`.
- `context` is synced only for models NEAR AI hosts itself (`owned_by = "nearai"`), where `context_length` is the serving `max_model_len`. On relayed routes the figure comes from the upstream aggregator and is often rounded below the lab entry, so syncing it would publish a cap the host does not impose. Where it is synced it is taken as the lower of the two values, so a smaller verified cap survives.
- `limit.output` is never synced. `max_output_length` is advisory rather than enforced: a request above it is accepted, and only exceeding the context window is rejected.
- No capability is taken from the endpoint, because its capability fields are wrong in both directions. `supported_features` lists `reasoning` for relayed routes that accept every documented reasoning parameter and still return no reasoning content, and omits it for others that plainly reason. `input_modalities` advertises image input for routes that reject it, and also reports an `embedding` modality the schema has no value for.
- `capabilities.tools`, `structured_output` and lifecycle `status` are hand-authored.
- New models are created as `base_model` overlays carrying only `cost`, keyed to the lab entry at `models/<lab>/<model>.toml` (NEAR AI namespaces such as `qwen`, `x-ai` and `z-ai` are mapped to `alibaba`, `xai` and `zhipuai`). Everything else, including limits, modalities, release date and knowledge cutoff, is inherited from the lab entry.
- A new model whose lab entry has `reasoning = true` is not created. The endpoint says nothing about how a route turns reasoning on, off or up, so the run opens a deduped GitHub issue asking for the route's controls to be researched and hand-authored in `capabilities.reasoning`. Once that file exists, the sync keeps it priced like any other. Reasoning is judged from the lab entry, never from `supported_features`.
- A live model with no lab entry is not created either, and opens a missing-model issue. `openai/privacy-filter` is skipped silently because the token-cost schema cannot describe it.
- Absence removes a model, so the fetch refuses a response carrying fewer than twenty models: a truncated list that still parses would otherwise be indistinguishable from a mass retirement. A local entry the catalog cannot price is republished unchanged rather than dropped, because dropping it would delete a route that is still served.

## Neuralwatt Notes

Neuralwatt is implemented in `packages/core/src/sync/providers/neuralwatt.ts`.

- Source endpoint: the public `https://api.neuralwatt.com/v1/models` ([documentation](https://docs.neuralwatt.com/api/models)). The sync sends no credentials and requires `scope = "public"`, because a keyed response can include models granted to one account.
- The API is authoritative for prices, context, output limit, input modalities, tool calling, JSON mode, reasoning and its effort levels, and deprecation. Flex prices are already discounted. A null output limit means the whole context.
- `thinking_token_budget` support varies by serving build and the API doesn't state it. An authored `budget` is kept and never added.
- Kimi K3.1 Pro returns reasoning in `reasoning_content`; the others checked on 2026-12-30 use `reasoning`. The API doesn't state this, so an authored value is kept and new entries use `REASONING_CONTENT_MODELS`.
- `base_model` comes from the Hugging Face checkpoint, with quantization suffixes removed. If that checkpoint has no lab file, the model is skipped, its existing file is left alone and a missing-model issue is opened the first time. When the API names no checkpoint, the authored `base_model` is kept, or a new entry tries its model ID.
- Tracking aliases such as `nw-small` can move to a new lab model. The sync then keeps only the display name from the old file and reports the move, because the header comments and `budget` need a check by hand.
- `deleteMissing: false`: a retired ID can keep working as an alias of its successor. Missing files are kept and reported.
- Prompt caching is automatic, so a model with a `cached_input_per_million` price gets `cache = { implicit = true }`. Authored cache details are kept.
- Models with a `capabilities.task` (decision and embedding models) are not synced.

## Obscurify.ai Notes

- Obscurify.ai is implemented in `packages/core/src/sync/providers/obscurify.ts`.
- Source endpoint: the public `https://obscurify.ai/v1/models` (no API key).
- Existing models are updated from per-token `pricing.prompt` and `pricing.completion`, scaled to per-1M prices. `pricing.input_cache_read` and `pricing.input_cache_write` are synced only into files that already declare that cache price: each model's caching is confirmed live before it is added.
- `context_length` only ever lowers the inherited context limit; it can report the lab's window rounded up (1048576 for 1M). Output limits, reasoning controls and other capabilities stay hand-authored.
- `tools = false` overrides the lab's tool calling. Display names are not synced: the endpoint prefixes the lab name (`Z.ai: GLM 5.3`). Decision models (`decisions = true`) are skipped.
- New models are not created automatically (`skipCreates`) and open no missing-model issues (`trackMissingModels: false`): the endpoint lists hundreds of models the catalog does not carry. It lists only models serving at that moment, so local files missing from a response are kept (`deleteMissing: false`) and reported.

## Phala Notes

- `bun models:sync phala` updates token prices and context windows for existing models from [Phala's public catalog](https://inference.phala.com/v1/models). Some transcription and image models omit `context_length`. When the field is absent, the local context is preserved.
- New text models go through the missing-model issue flow. A partial response can omit active models, so the sync retains unlisted files and reports them for manual review.

## Unrestricted Notes

- Unrestricted is implemented in `packages/core/src/sync/providers/unrestricted.ts`.
- Source endpoint: the public `https://api.unrestricted.sh/v1/models` (no API key).
- Existing models are repriced from `pricing.input` and `pricing.output`, which the endpoint states in USD per 1M tokens. `pricing.cached_input` is synced only into files that already declare a cache price.
- Limits, names, reasoning controls and other capabilities stay hand-authored from the live probes in each file's header.
- New models are not created automatically (`skipCreates`) and open no missing-model issues (`trackMissingModels: false`). The endpoint lists only models serving at that moment, so local files missing from a response are kept (`deleteMissing: false`) and reported.
- Retired ids that the API still accepts and serves as their successor are listed in `RETIRED_ALIASES` in `unrestricted.ts`. The endpoint no longer lists them, so their files (hand-marked `status = "deprecated"`) are repriced from the successor's row. Remove an id from the map together with its file once the API stops accepting it.

## OpenAI Notes

- OpenAI is implemented in `packages/core/src/sync/providers/openai.ts`.
- Source endpoint: `https://api.openai.com/v1/models`.
- Required auth: `OPENAI_API_KEY` from an automation account with access to the full first-party catalog.
- The endpoint is used only to monitor catalog availability. Existing TOMLs are preserved byte-for-byte, including models absent from the response, because model access can be scoped to the API project.
- Fine-tuned and customer-owned models are excluded. Unknown first-party models are ignored because the endpoint does not provide enough lifecycle or visibility metadata to distinguish public catalog additions.

## Respan Notes

Respan is implemented in `packages/core/src/sync/providers/respan.ts`.

- Run it with `bun models:sync respan`. The source is public; no API key or workflow secret is needed.
- Source: `https://api.respan.ai/api/v1/models`, which lists each model's billed input and output price (USD per million units of `*_price_unit`) and nothing else that is reliable per route. Only rows priced per token sync.
- The sync owns the input and output price of files already in `providers/respan/models`. Everything else stays hand-authored: `base_model`, reasoning controls and cache kinds. Cache prices, context tiers, a reasoning price, audio prices and multipliers come from the lab's list, so when the billed price changes the sync drops them rather than publish lab values next to Respan's price.
- New models are not created (`skipCreates`); chat models whose lab file exists are listed in the notices. Files the list no longer prices are kept and reported.

## Meta Notes

- Run with `bun models:sync meta` or as part of the `direct` group. Registration also enables the hourly provider-specific workflow; no new secret is required.
- Sources: `https://dev.meta.ai/docs/models.md` and `https://dev.meta.ai/docs/pricing-rate-limits.md`.
- Meta's `/v1/models` endpoint is team-scoped and exposes IDs and registry timestamps, not pricing or limits. Use the public documentation instead of treating account-visible IDs as public catalog additions.
- Sync only the token-priced text models in the public model table. Update standard/contributor input, output, and cached-input USD/MTok prices and context windows. Keep output limits, modalities (including audio support caveats), reasoning controls, dates, inheritance, and other authored fields unchanged.
- New documented models open deduped missing-model issues for manual authoring (`skipCreates`), while `skippedNotice` reports the count only; local models absent from the docs are retained (`deleteMissing: false`). Image generation, transcription, and self-hosted models are outside this sync's scope.
- Missing tables, unknown pricing tiers, invalid prices/limits, and duplicate model rows fail before writing. Documentation format changes require updating the parser, not guessing defaults.

## OVHcloud Notes

OVHcloud AI Endpoints is implemented in `packages/core/src/sync/providers/ovhcloud.ts`.

- Source endpoint: `https://catalog.endpoints.ai.ovh.net/rest/v2/openrouter`.
- No auth required: the catalog is public.
- Model IDs are lowercased from the catalog `id` to match the existing TOML paths under `providers/ovhcloud/models`.
- API prices are per-token strings and are converted to per-1M-token numbers; free models (price `0`) get no `[cost]` section.
- `reasoning`, `tool_call`, and `structured_output` come from `supported_features`; `temperature` comes from `supported_sampling_parameters`.
- Authored `reasoning_options` are preserved for reasoning models. `Qwen3-32B` supports toggling reasoning through OVHcloud's documented `/no_think` prompt control. Both gpt-oss models support `low`, `medium`, and `high` reasoning effort. The Qwen3.5 models support `none`, `low`, `medium`, and `high`; Qwen3.6-27B additionally supports `minimal`.
- `attachment` is derived from non-text `input_modalities`, and `open_weights` from the presence of `hugging_face_id`.
- `release_date`/`last_updated` default to the catalog `created` timestamp but preserve any existing hand-authored dates; `knowledge`, `family`, `status`, `interleaved`, and `limit.input` are preserved when present.

## Fireworks AI Notes

Fireworks AI is implemented in `packages/core/src/sync/providers/fireworks-ai.ts`.

- Run it with `bun models:sync fireworks-ai` or `bun fireworks:sync`.
- Source endpoint: `https://api.fireworks.ai/v1/serverless/models`; required auth: `FIREWORKS_API_KEY`.
- The serverless catalog exposes one row per serving mode with live per-million-token pricing, invocation identifiers, aliases, advertised context length, and input/output modalities.
- Standard rows update base-model IDs. Fast and other alternate-resource rows update the model or router named by `usage_identifier`; their aliases are tracked as additional invocation IDs. Standard-path aliases inherit the base model's flag modes. Flag-only modes such as Priority become priced `experimental.modes` with the required request-body `service_tier` instead of duplicate catalog IDs. A priority-only model remains discoverable with that service-tier recipe on its base ID.
- New text/vision invocation IDs are reported but not created automatically because the endpoint does not yet provide output limits, reasoning controls, tool support, or open-weight status. Embedding/reranking rows are ignored because the catalog provider entries describe generation models.
- Pricing and modalities come from the matching serverless serving mode; complete API pricing can seed an existing model whose authored TOML has no cost. Existing exact context caps smaller than the advertised API value are preserved, while a lower API ceiling is applied. Authored output limits, reasoning options, tool support, and other metadata not exposed by the endpoint are preserved.
- Dated cached-input promotions that the endpoint reports directly as the discounted rate without an expiry are listed in `PROMO_CACHE_READ` (currently `accounts/fireworks/routers/kimi-k3p2-flash-flex`, `$0` through `2027-01-31`, standard `$0.003`) so sync keeps the standard base price before `until` while preserving the file's dated `[[cost.multipliers]]` window; open-ended `$0` cached-input rates (such as `deepseek-v4p1-flash-1214-flex`) sync as `0`.
- Models absent from the serverless response are retained for manual lifecycle review.

## DigitalOcean Notes

- DigitalOcean is implemented in `packages/core/src/sync/providers/digitalocean.ts`.
- Source endpoints: `https://api.digitalocean.com/v2/gen-ai/models` for lifecycle and reasoning metadata, and the public `https://api.digitalocean.com/v2/gen-ai/models/catalog` for availability, modalities, limits, and pricing.
- Required auth: `DIGITALOCEAN_API_TOKEN` or `DIGITALOCEAN_ACCESS_TOKEN` for the control-plane model endpoint; the model catalog is public.
- The sync manages serverless text-output models. Other model types, dedicated-only models, and local models absent from the API are retained for manual lifecycle review.
- Catalog pricing updates standard, cache-read, cache-write, and extended-context rates while preserving authored reasoning and audio prices.

## Vercel Status

Vercel is intentionally not wired into `bun models:sync` right now. Keep using the existing `vercel:generate` script until Vercel sync behavior is redesigned and reviewed separately.

`vercel:generate` reads `reasoning_options` from the public Vercel AI Gateway `/v1/models` catalog when present. It removes a redundant toggle if effort includes `none`, retains authored controls when catalog controls are absent or unrecognized, and treats an explicit empty list as no caller controls. This does not change the Vercel scheduling policy above.

Do not add Vercel model changes to OpenRouter sync PRs.

Batch variants (`<id>-batch`, https://vercel.com/docs/ai-gateway/models-and-providers/batch-processing) are folded into their base model's file as a batch multiplier, as on OpenRouter (see the batch notes above). Only language models are folded in; a media model's variant is reported.

## Chutes Notes

Chutes is implemented in `packages/core/src/sync/providers/chutes.ts`.

- Run it with `bun models:sync chutes` or `bun chutes:sync`.
- Source endpoint: `https://llm.chutes.ai/v1/models`; no auth required (the model list is public).
- Model IDs map directly to TOML paths under `providers/chutes/models`.
- `reasoning`, `tool_call`, and `structured_output` come from `supported_features`; `temperature` comes from `supported_sampling_parameters`.
- Reasoning controls (`capabilities.reasoning`) are hand-authored, not derived: the API advertises a `reasoning` capability but no toggle or effort parameter, while the models accept a `chat_template_kwargs` thinking switch (`enable_thinking` for Qwen/Gemma, `thinking` for Kimi/GLM/DeepSeek). The sync leaves the field unset so authored options survive; new reasoners without an entry still default to an empty array.
- TEE model IDs emit `base_model` references to matching `models/` metadata; checkpoints without a canonical entry (e.g. `Qwen3-235B-A22B-Thinking-2507`, `DeepSeek-V3.2`) are written inline, unless the existing file hand-authors a `base_model`: then that `base_model` is kept and the file stays factored (host fields only). ID-based resolution still wins when it matches, so this only covers fine-tunes served under their own org, such as `dealignai/...`.
- `attachment` is derived from non-text `input_modalities`, and all models are `open_weights`.
- `release_date`/`last_updated` default to the API `created` timestamp but preserve existing hand-authored dates; `knowledge`, `family`, `status`, `interleaved`, and `limit.input` are preserved when present.

## Requesty Notes

Requesty is implemented in `packages/core/src/sync/providers/requesty.ts`.

- Run it with `bun models:sync requesty` or `bun requesty:sync`.
- Source endpoint: `https://router.requesty.ai/v1/models/managed`; no auth required (the managed catalog is public).
- The endpoint is the source of truth for prices, limits and capability flags. `preserveBaseModels` and `preserveDescriptions` are both `false`, so an upstream correction wins over a previously committed value. The translation reads two things back from the existing file:
  - `base_model`, but only when `resolveRequestyBaseModel` has no match for the ID. This keeps a route linked to its lab by hand (e.g. `seed-1.8` → `bytedance-seed/seed-1-8`). A hand-linked file also keeps a curated `name` (e.g. `inkling-256k` → "Inkling 256K"); it is dropped when it equals the lab's.
  - A curated `status`. The catalog's `retires` date is not synced, so `status = "deprecated"` is set by hand once a route retires.
- A catalog `max_output_tokens` of 0 means unknown. A linked file then inherits the lab's `limit.output` instead of the context-window fallback, unless the lab's output exceeds the context the route serves (then the context is the cap).
- Managed IDs are bare (`claude-opus-4-7`), `vertex/`-prefixed (`vertex/claude-opus-5-6`), or region-pinned (`gpt-5.4@eu`, `vertex/claude-haiku-5-5@eu`) rather than OpenRouter-shaped, so they resolve through `resolveModelMetadataBaseModel` after stripping `@<region>` and any leading `vertex/`. Those qualifiers are added to the display name (`(Vertex)`, `(EU)`, `(Vertex, EU)`) so pinned routes stay distinct from bare ones. Resolved and hand-linked models emit `base_model` plus provider-specific overrides only; unmatched IDs are written as standalone files.
- Anthropic files `.0` releases with an explicit `-0` (`claude-sonnet-4-0.toml`) while later point releases drop it, so bare `claude-<tier>-<major>` IDs retry against the `-0` filename.
- Region variants are written as separate models: `gpt-5.4` and `gpt-5.4@eu` are distinct files that share a `base_model` and differ only in served pricing and limits.
- Prices are per-token USD and are converted to per-1M-token numbers. `pricing[]` bands become `cost.tiers`, with the first band as the flat `cost`. Price fields are nullable upstream, so a route quoting no prices gets no `[cost]` section rather than a fabricated zero.
- `supports_system_mid_conversation` owns `capabilities.system_updates`: `true` writes it, `false` removes it (and a new file doesn't inherit it from its predecessor), and a row without the field leaves the file's value.

## Venice Notes

Venice is implemented in `packages/core/src/sync/providers/venice.ts`.

- Run it with `bun models:sync venice` or `bun venice:sync`.
- `VENICE_API_KEY` is optional locally and includes models visible to that account when set.
- Models missing from the API response are removed from the Venice catalog.
- Every Venice model uses `base_model`; flattened IDs are matched to provider-agnostic metadata before provider-specific overrides are written.
- A model whose ID or name says Uncensored, Abliterated or Heretic is Venice's own fine-tune and only matches metadata that names the same fine-tune, so `qwen-3-6-plus` ("Qwen 3.6 Plus Uncensored") stays a standalone file.
- Every Venice model declares `reasoning_options`; models without API-provided effort levels use an empty array.

## engy Notes

engy is implemented in `packages/core/src/sync/providers/engy.ts`.

- Run it with `bun models:sync engy` or `bun engy:sync`.
- Source endpoint: `https://api.engy.ai/v1/models`; no auth required.
- The endpoint owns `cost.input`, `cost.output` and `cost.cache_read` while quoted, `limit.context` when positive, and `modalities` when it sends a recognised list (`file` maps to `pdf`).
- Every other authored field is preserved, including `limit.input`/`limit.output`, `reasoning_options`, `interleaved` and the other cost keys; no public endpoint reports them.
- `context_length` is `max_input + max_output`. When it no longer matches the authored split, the file is left alone and the model gets a `[missing-model]` issue to re-read the split from the authenticated `https://engy.ai/api/v1/models`.
- A price that is not a non-negative number fails the run; a row with an empty `id` is ignored.
- `skipCreates` and `trackMissingModels` are set: a created file would ship `limit.output = 0`. Unseen IDs open deduped `[missing-model]` issues.
- `deleteMissing` is `false`: the list is unauthenticated and `{"data":[]}` passes the schema, so a truncated 200 must not delete hand-measured files; they are retained and reported.
- An authored `base_model` wins over the resolver, so a miss never de-factors a committed file.
- Authoring a model from a `[missing-model]` issue:
  - Take `limit.input` and `limit.output` from `max_input_tokens` and `max_output_tokens` in the authenticated list. If the id is absent there, do not copy a sibling's split without saying so in the header; engy accepts an over-cap `max_tokens` (65,537 passes where the listed cap is 65,536), so a request cannot confirm the cap.
  - Point `base_model` at the lab entry for the exact id, adding it under `models/` if it is missing. Pointing at a sibling is not a substitute: because an authored `base_model` wins, the sync never corrects it later.
- Per-token USD string prices become per-1M, rounded to six decimals; two would carry float error otherwise.
- Modalities are sorted into catalogue order; wire order is arbitrary.

## SayGM Notes

SayGM is implemented in `packages/core/src/sync/providers/saygm.ts`.

- Run it with `bun models:sync saygm`.
- Source endpoint: `https://api.saygm.com/v1/models`; no auth required.
- SayGM routes each request to one of several operators, so a call settles anywhere between `price_range.floor` and `price_range.route_ceiling`. The sync publishes `route_ceiling` (`basis: "highest_eligible_offer"`), the most a request can cost; the headline `pricing` is the cheapest offer and is not read. Nano-dollars per MTok are divided by 1e9.
- The endpoint owns only the prices the file already authors: text input and output, cache read and write (one write price is the 5-minute rate; `"5m"`/`"1h"` when the file has both), the context override at SayGM's `long_context_threshold_tokens`, and audio and image prices. A dimension the list omits keeps its authored value, and a price the file does not author is never added. A context override at another threshold is left as authored and reported.
- Everything else is hand-authored from the lab entry and live probes: reasoning controls, cache kinds, limits, modalities, API tables and header comments.
- `skipCreates` and `trackMissingModels` are set: a created file would guess the reasoning controls. Unseen available ids open deduped `[missing-model]` issues; rows with `available: false` are ignored.
- `deleteMissing` is `false`: the list is unauthenticated and `{"data":[]}` passes the schema. A model that leaves the list or is listed as unavailable is retained and reported.
- A `price_range` in another currency fails the run.

## Standalone Generators

Some provider scripts in `packages/core/script/generate-*.ts` are not wired into `bun models:sync`. When updating those scripts, preserve existing `base_model` and `base_model_omit` fields for generated TOMLs that already use model metadata inheritance. New inheritance-aware output should use `base_model`; do not reintroduce legacy `[extends]` syntax.

## ai& Notes

- Endpoint: `GET https://api.aiand.com/v1/api.json` (public, no auth). The module reads the `aiand` provider entry; `AIAND_API_URL` overrides the endpoint for staging dry runs.
- The feed publishes this repo's `api.json` shape, so translation is near-identity. The feed is authoritative for prices (including `cache_read`), limits, capability flags, modalities, gateway-enforced `reasoning_options`, and `deprecated` status; the `aiand` entry lists only models whose catalog metadata is complete.
- Curated values win for `name`, `description`, `knowledge`, `release_date`, and `last_updated` — the feed's `last_updated` tracks catalog-row edits, not model revisions, and release dates are lab metadata the gateway is not authoritative for. A curated alpha/beta `status` survives a feed that omits one; a curated `deprecated` does not, since the feed owns deprecation and absence means active.
- On base-factored files, lab-owned fields (`name`, `description`, `family`, `release_date`, `last_updated`, `knowledge`, `open_weights`) are never asserted from the feed: they appear only as deltas the authored TOML already carried on top of its `base_model` (read via `context.authored()`, never the base-resolved merge), so a full-inline file being factored for the first time — or a new file — inherits the lab entry outright. A new feed id resolves its `base_model` by normalized match against `models/` and is skipped with a report notice when nothing resolves — an unfactored full definition is never created. An empty feed fails the run rather than deleting the local catalog.
- `family` passes through `ModelFamily.safeParse` and is omitted when unknown.
- A skipped new id is returned from `missingModelID` (the only skip is "no lab base yet"), so the runner preserves any existing local entry and opens a deduped missing-model issue for the lab metadata.
- `preserveDescriptions` is off: the runner must not re-inject a pre-factor authored description when the translator leaves it unset, or a full-inline → factored transition would recreate a lab-identical override. Created files get a leading header from `translateModel` naming the single reasoning wire path (`reasoning_effort`, "none" = off). `toggle` and `budget_tokens` controls are parsed (so a feed that publishes one never aborts the run) but never written, from feed or authored file: ai& has no separate on/off or token-budget field, so they cannot be true of this host.
- `interleaved` comes from the feed when published, else the authored value, else `{ field = "reasoning_content" }` for reasoners — every ai& reasoner streams thinking in `message.reasoning_content`, so a new reasoner is never created without its side channel.
- A reasoner never gets an invented `[]`: an omitted feed list keeps the authored controls, and a non-empty list whose effort values the schema doesn't know yet does too; when neither yields a schema-valid set the model fails with `MissingReasoningOptionsError` — the runner preserves the local file and routes the id to the missing-model issue flow. Only an explicit `[]` published by the feed is written as "no caller control".

## Abacus Notes

- Endpoint: `GET https://routellm.abacus.ai/v1/models` (public, no auth). `ABACUS_MODELS_URL` overrides it for staging dry runs.
- Only `model_type = "text_generation"` rows are synced; rows with other model types are outside the synced source set. Within text rows, those whose resolved lab model is non-chat (image, transcription, audio, video, …) are skipped; the sync does not carry per-model skip lists. `sourceID` names every skipped text row in the sync report, and an existing hand-authored file for a skipped row is kept.
- `base_model` comes from the authored TOML when present, else from the lab metadata tree. The module tries the feed id, its id without the vendor prefix, and the feed's `provider`-qualified forms (including the id after a `<provider>.` prefix for region-prefixed serving ids). Serving-tier ids that resolve to an earlier lab id are handled by the shared resolver and get a generic variant name (`<lab name> <suffix>`), using the feed's display name or description when they add detail; an authored display name or description is kept.
- Lab-owned fields are never asserted from the feed; only host deltas and the authored file's own values are written, so new files factor against the lab model instead of copying the feed's display copy.
- Headers are authoritative (`authoritativeHeaders: true`): every sync writes a uniform header from the current feed response. It mirrors the feed fields and records only generic host evidence: the reasoning audit, the Chat Completions freeform note for GPT-5+ ids, the structured-output citation when an authored capability enables it, and computed limit-cap notes. It never carries model-id-specific note maps.
- RouteLLM is authoritative for rates (per-token strings), context/output limits, input/output modality kinds, and the `thinking` and `tools` flags. Rates convert by x1e6 to USD per million tokens. A silent feed field preserves the authored host value, an explicit `false` clears the corresponding support, and authored cache-write prices, TTLs, cost tiers and other cost fields the feed does not state survive a price rewrite.
- A feed limit below the lab cap overrides the lab limit. A feed value above the lab cap inherits the lab limit and clears a stale authored override, unless the feed still states the exact authored extension, which is kept. A silent feed field preserves the authored limit. Non-empty feed modality arrays are required; an absent or empty one fails the parse rather than writing empty modalities.
- Reasoning follows the feed's `thinking` flag: an explicit `false` clears reasoning support, and a silent value keeps the authored value. A reasoner on this host is always-on with no caller control; an authored `[]` is kept and a new reasoner gets `reasoning_options = []`.
- Input modalities are the lab's MIME list filtered to the kinds RouteLLM accepts, so a narrower RouteLLM surface does not widen the model or fall back to generic `image`. An authored MIME list (its order, variants and any narrower MIME set) survives when it covers the same accepted kinds; otherwise the lab's accepted MIME list replaces it.
- Local models absent from the feed are retained and reported for manual lifecycle review (`deleteMissing: false`): the feed is public and unauthenticated, so one response that drops a served model must not delete its file. A feed row with no lab metadata and no local file is returned from `missingModelID` so the issue flow can author its lab definition instead of the sync inventing dates or weights. An empty feed fails the run.

## Entrim Notes

Entrim is implemented in `packages/core/src/sync/providers/entrim.ts`.

- Run it with `bun models:sync entrim` or `bun entrim:sync`.
- Source endpoint: `https://api.entrim.ai/v1/models`; no auth required.
- Every model ID maps directly to its TOML path under `providers/entrim/models`. Per-token USD string prices become per-1M prices rounded to six decimals.
- The list owns `cost` (input, output and cache read), lifecycle `status` and limits. `status: "stable"` clears `status`; `"beta"` and `"alpha"` map to the schema values; `"deprecated"` sets `status = "deprecated"`. A future `retires_at` date does not change the status.
- Limits are normally taken from `max_input_tokens` and `max_output_tokens`. When the API renders a lab-decimal window in binary (1,048,576 for 1M, 393,216 for 384K), the authored decimal value is kept, as on the existing DeepSeek and GLM entries. A zero or negative limit counts as missing and keeps the current limit.
- Everything else is hand-authored and preserved: capabilities, reasoning controls, cache kinds, API tables and headers.
- A listed model is removed once its `retires_at` date arrives (UTC). Models missing from the list are retained and reported for manual review (`deleteMissing: false`): the list is about ten rows, so a response cut short must not delete files. An empty or duplicate list fails before any writes.
- `skipCreates` and `trackMissingModels` are set: new remote IDs open deduped `[missing-model]` issues for a human to author their controls.

## Groq Notes

- Source endpoint: `https://api.groq.com/openai/v1/models`, which needs `GROQ_API_KEY` (the workflow reads it from AWS Secrets Manager as `models.dev/release/GROQ_API_KEY`).
- Update-only for priced text models that already have a file: prices, the `input_cache_read` rate, `context_window` and `max_completion_tokens` come from the list. Reasoning efforts, service tiers, the Responses API and web search fees stay hand-authored, and new remote IDs open missing-model issues.
- The list gives every model a cache rate at half its input price, even models Groq's [prompt caching page](https://console.groq.com/docs/prompt-caching) doesn't support, so the sync only updates a cache price the file already has.
- Speech, transcription and unpriced models are left alone, and nothing is deleted when a model drops out of the list; mark it `status = "deprecated"` by hand.

## Nodecode

Nodecode is implemented in `packages/core/src/sync/providers/nodecode.ts`.

- Run it with `bun models:sync nodecode`. Both sources are public; no API key or workflow secret is needed.
- Sources: `https://api.nodecode.ai/v1/models` (live served models, limits, and active prices) and `https://nodecode.ai/docs/pricing.md` (canonical USD/1M-token pricing table).
- Nodecode charges one price at all hours, so the sync reads prices from `pricing.md` and verifies that `/v1/models` lists the same prices, failing loudly on any drift.
- The long-context band comes from `/v1/models` `pricing.long_context`: cached input over `over_tokens` costs `cached_input_times` the cached price, while input and output keep the base price, so the file's context override stays cache-only. A `long_context` field the sync can't price fails the sync.
- A chat model with no `pricing.md` row, or no pricing on `/v1/models`, keeps its file's prices and is named in the sync's notices.
- Non-chat models (`nodecode-image-v1`) and classifier models (`nodecode-decide-v1`) are skipped; new chat models are reported rather than auto-created (`skipCreates: true`, `deleteMissing: false`) so reasoning probes, APIs, and `base_model` links stay hand-authored.

## Wafer Notes

Wafer is implemented in `packages/core/src/sync/providers/wafer.ai.ts`.

- Run it with `bun models:sync wafer.ai` or `bun wafer:sync`.
- Source endpoint: `https://pass.wafer.ai/v1/models`; no auth required. The request sends no key on purpose: with a key the list returns that account's rates instead of list prices.
- Every model ID maps directly to its TOML path under `providers/wafer.ai/models`.
- The list owns `cost` (input, output and cache read) and limits. Prices come from `wafer.pricing`, in US cents per million tokens: a `*_microcents_per_million` field is the exact rate and is used where the list has one; the `*_cents_per_million` field next to it is rounded to whole cents and is read only where the list has no microcents field, which it leaves out for an input or output rate that is a whole number of cents. A currency other than `usd` fails the parse.
- `limit.context` is `wafer.context_length`. `limit.output` is `wafer.max_output_tokens` when that is a separate cap below the context window. `null`, or a value at or above the window, means output is bounded only by the window: the lab's output limit then applies, and an output limit the file holds from an earlier list is removed (a file with no `base_model` keeps its own). A limit that matches the lab model's is left to the lab file: it stays inherited, and an override the file holds for it is removed. A zero or negative limit, or a row without the field, counts as missing and keeps the current limit.
- Everything else is hand-authored and preserved: capabilities, reasoning controls, input formats, cache kinds, API tables, descriptions and headers. The list's `reasoning_effort` values are not copied: the reviewed controls differ from the list where Wafer's docs or the model's chat template say so (GLM-5.3 leaves out `none`, Qwen3.8-27B takes `xhigh` for the list's `high` and `max`), and the list names a level the schema has no value for (`xlow`).
- Models missing from the list are retained and reported for manual review (`deleteMissing: false`): the list is about fifteen rows, so a response cut short must not delete files. An empty or duplicate list, or a model listed at $0 for both input and output, fails before any writes: no listed model is free, so that row is a promotion or a bad response and must not replace a paid price.
- `skipCreates` and `trackMissingModels` are set: new remote IDs open deduped `[missing-model]` issues for a human to author their controls.

## Teapot Router Notes

Teapot Router is implemented in `packages/core/src/sync/providers/teapot-router.ts`.

- Run it with `bun models:sync teapot-router`. The source is public; no API key or workflow secret is needed.
- Source endpoint: `https://teapotrouter.com/api/pricing`, no auth required. It lists every served model with the billing ratios of the standard account group that serves it (`standard_group` with `standard_group_ratio`: `claudecode` for Claude, `codex` for GPT) and `quotaPerUnit`. The catalog's prices are what a standard account pays, in USD per million tokens.
- A model bills per token in one of two ways, and both are read. By ratios: input is `model_ratio x (1,000,000 / quotaPerUnit) x standard_group_ratio`, output is input x `completion_ratio` and a cache read is input x `cache_ratio`. By expression (`billing_mode = "tiered_expr"`, the GPT models): `len <= N ? tier("standard", p * a + c * b + cr * c + cc * d + cc12h * e) : tier("long_context", ...)`, where a price is the variable's coefficient x `standard_group_ratio` and the long-context band applies to requests with more than `N` input tokens (written as `gt`). The expression's input, output and cache-read prices must equal what the ratios give; a disagreement, an unknown billing mode or any other expression shape fails the sync before a file is touched.
- The sync owns every token price the list states on files already in `providers/teapot-router/models`: input, output and cache read and, for a model billed by expression, the 30-minute cache write price and the long-context tier. A price or tier the list no longer states is removed. The ratios give no cache write price for Claude, so a Claude file's write price stays hand-authored. Only the 30-minute write is written, because these files catalog Chat Completions, where the 12-hour lifetime can't be selected; a file with an `[api.responses]` table gets the 12-hour write price too. Prices are rounded to 6 decimals.
- Everything else is hand-authored and preserved: limits, capabilities, reasoning controls, API tables, descriptions and headers. Models missing from the list are kept and reported for review (`deleteMissing: false`).
- New models are not created (`skipCreates`): their reasoning controls need research, so new remote IDs are listed in the notices instead of opening issues (`trackMissingModels: false`). A model the list doesn't price per token (a per-request price, or a $0 price) is skipped and named in the report.
- An empty, short (fewer than 10 rows) or duplicate list, or one with `configured` false, fails before any writes.
