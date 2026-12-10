![Checkout now checks inventory before pricing; Accept quote request: Start the checkout quote.; Check availability: Ask Inventory before fetching a price.; Return quote: Send the Pricing response back to the caller.; Inventory API (External service): Availability lookup.; Pricing API (External service): Existing quote provider.; availability to inventory: added: GET /availability; quote to pricing: context: GET /quote](diagram.svg)

Solid arrows show authored flow, branches, and retries; dotted open arrows show references. Static evidence kinds remain in the SVG descriptions and layout metadata.

- **availability → inventory: added: GET /availability** — [after: service.py:4](https://github.com/pr-flow-fixture/interactions/blob/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/service.py#L4-L4)
- **quote → pricing: context: GET /quote** — [before: service.py:4](https://github.com/pr-flow-fixture/interactions/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/service.py#L4-L4) · [after: service.py:5](https://github.com/pr-flow-fixture/interactions/blob/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/service.py#L5-L5)
