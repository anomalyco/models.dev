Architect Inference Models

The model files of this provider are hand-authored. This file states where each value comes from and why no sync module writes them yet.

Sources
- Ids: `GET https://router.inference.ai.exchange/v1/models`
- Context and structured output: `GET https://router.inference.ai.exchange/v1/exchange/models` (`max_input_tokens`, and `response_format.json_schema` in `capabilities`)
- Prices: `GET https://router.inference.ai.exchange/v1/exchange/book`, sampled as below
- Fee: https://liquidinference.ai/docs/fees

Prices
- The exchange runs an auction for each request, so the charge varies. A price in a file is a guide: the typical price of the model, with the exchange fee.
- Method: take the book every 5 minutes for one hour. In each sample, keep the chat offers, add the fee to each rate, and take the lowest rate of each independent supplier (`affiliation_group`, else `provider_id`). The sample price is the median across suppliers. The file price is the median of the 13 sample prices.
- The fee is the larger of 5% of the rate and a floor for each kind of token: 0.01 for input and output, 0.001 for cache read, in USD per 1M tokens.
- A cache read price uses only the offers that quote a cache read rate.
- The current prices use the 13 samples from 16:14 to 17:14 UTC on 2026-12-08.

Why the prices are hand-authored
- An offer stays on the book for minutes, and the seller quotes it again on a timer. A late quote takes the offer off the book until the next one.
- Some markets have two price clusters. On 2026-12-08, `kimi-k3.1-pro` had output offers at 2.4, 2.4, 2.4, 10, 10, 10 and 15. Its median was 10 with all seven offers and 6.2 when one offer at 10 or more was missing.
- `deepseek-v4-flash-0731` had an input median of 0.14, 0.25 and 0.1745 in three reads within 90 seconds, because one seller with two offers left the book and came back.
- A sync module that copies a median of one read on a timer would open a price change for each such gap. One read also gives two votes to a seller with two offers.
- The hour of samples above removes both effects. The exchange will publish the same price as `reference_price` on `/v1/exchange/models`, over 24 hours of samples. A sync module can then read that one field.

Listing bar
- A model is listed when at least 3 independent sellers offer it with tools, and at least 3 of them have the last health state `UP` (`GET https://router.inference.ai.exchange/v1/exchange/health`).
- Reasoning controls need a probe of the host's dispatch, so they stay hand-authored after a sync module exists.
