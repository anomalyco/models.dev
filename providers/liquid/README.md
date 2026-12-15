Architect Inference Models

`bun models:sync liquid` writes the prices of the model files of this provider. Every other value (ids, limits, reasoning controls) is hand-authored. This file states where each value comes from. The sync rules are in `sync.md` (Architect Inference Notes).

Sources
- Ids: `GET https://router.inference.ai.exchange/v1/models`
- Context and structured output: `GET https://router.inference.ai.exchange/v1/exchange/models` (`max_input_tokens`, and `response_format.json_schema` in `capabilities`)
- Prices: `reference_price` on `GET https://router.inference.ai.exchange/v1/exchange/models` (https://liquidinference.ai/docs/market#reference-price)
- Fee: https://liquidinference.ai/docs/fees

Prices
- The exchange runs an auction for each request, so the charge varies. A price in a file is a guide: the typical price of the model, with the exchange fee.
- The exchange has no list price. Its docs name `reference_price` as the price to list in a catalogue: each hour the exchange takes the lowest rate of each independent supplier, then the median across suppliers, and `reference_price` is the median of those samples over the last 24 hours, with the fee.
- The fee is 5% of the supplier's charge, with no minimum (https://liquidinference.ai/docs/fees). A fixed fee for each job is not in the price.
- The sync copies `reference_price` into each file that has a price. When the exchange gives no reference price for a model or a kind of token, the file keeps its price.

Why one read of the book is not a price
- An offer stays on the book for minutes, and the seller quotes it again on a timer. A late quote takes the offer off the book until the next one.
- Some markets have two price clusters. On 2026-12-08, `kimi-k3.1-pro` had output offers at 2.4, 2.4, 2.4, 10, 10, 10 and 15. Its median was 10 with all seven offers and 6.2 when one offer at 10 or more was missing.
- `deepseek-v4-flash-0731` had an input median of 0.14, 0.25 and 0.1745 in three reads within 90 seconds, because one seller with two offers left the book and came back.
- A median of one read would change with each such gap, and would give two votes to a seller with two offers. The 24 hourly samples of `reference_price` remove both effects.

Listing bar
- A model is listed when at least 3 independent sellers offer it with tools, and at least 3 of them have the last health state `UP` (`GET https://router.inference.ai.exchange/v1/exchange/health`).
- Reasoning controls need a probe of the host's dispatch, so they stay hand-authored. The sync never creates a file.
