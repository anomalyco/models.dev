# models.dev: carry each model's facts beside its catalog entry

- Upstream: `anomalyco/models.dev`, mapped at `9c5b68f6` (packages/core/src/schema.ts
  v1 + schema-v2.ts). Deliverables: `client/check.ts` (reference client, bun/node) and
  `server/` (a listing item whose `describedby` carries the model-layer facts document
  `examples/facts/openai.gpt-6.1-sol.model.json` inline, contract H4).
- Integration point (registry side): the provider/model schema — an entry's own
  published facts (`limit.context` etc.) as a `describedby` descriptor beside the
  native entry, which the schema leaves untouched. Consumers then read facts with
  precedence user configuration > facts > bundled catalog (C4); most registry fields
  (limit.context/input/output, modalities, reasoning, pricing) already map onto facts
  paths in `spec/coverage.md`.
- Behavior: descriptor bytes are verified (size + sha256 over the exact bytes) and
  limits read type-checked; any failure is a warning and behavior is unchanged (C1-C5).
- Verification: `bun client/check.ts server/listing.json` prints
  `{"model":"gpt-6.1-sol","layer":"model","context":1050000,"output":128000}` with
  digest and size verified.
