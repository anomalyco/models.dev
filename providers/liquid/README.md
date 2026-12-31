Architect Inference Models

`bun models:sync liquid` writes the prices of the model files of this provider. Every other value (ids, limits, reasoning controls) is hand-authored. This file states where each value comes from. The sync rules are in `sync.md` (Architect Inference Notes).

Sources
- Ids: `GET https://router.inference.ai.exchange/v1/models`
- Context and structured output: `GET https://router.inference.ai.exchange/v1/exchange/models` (`max_input_tokens`, and `response_format.json_schema` in `capabilities`)
- Prices: `lowest_price` on `GET https://router.inference.ai.exchange/v1/exchange/models` (https://liquidinference.ai/docs/market#lowest-price)
- Fee: https://liquidinference.ai/docs/fees

Prices
- The exchange runs an auction for each request, so the charge varies. A price in a file is a guide: the price of the cheapest offer, with the exchange fee. A job costs more when that offer is full or does not support the request.
- `lowest_price` is the price to compare with the `openrouter` and `huggingface` entries, which list their cheapest provider. Each hour the exchange picks the offer that charges least for a typical job (4,000 input tokens, 30,000 cached input tokens and 650 output tokens). It prefers standard-tier offers that take tools and are not free. `lowest_price` is the median of those picks over the last 24 hours, and its three rates come from one offer.
- `reference_price`, in the same row, is the median across all sellers. Do not list it: most jobs cost less than it.
- The fee is 5% of the supplier's charge, with no minimum (https://liquidinference.ai/docs/fees). A fixed fee for each job is not in the price.
- The sync copies `lowest_price` into each file that has a price. A file keeps its price when the exchange gives no lowest price, when `since` shows less than 20 hours of samples, when the input or output rate is 0, or when no rate moved by more than 2%.

Why one read of the book is not a price
- An offer stays on the book for minutes, and the seller quotes it again on a timer. A late quote takes the offer off the book until the next one.
- When the cheapest offer is off the book for a few minutes, one read gives the price of the next offer, which can be several times higher. The median of 24 hourly picks does not move for such a gap.

Listing bar
- A model is listed when at least 3 independent sellers offer it with tools, and at least 3 of them have the last health state `UP` (`GET https://router.inference.ai.exchange/v1/exchange/health`).
- Reasoning controls need a probe of the host's dispatch, so they stay hand-authored. The sync never creates a file.
