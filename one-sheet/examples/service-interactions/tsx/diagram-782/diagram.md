![Checkout now checks inventory before pricing; Accept quote request: Start the checkout quote.; Check availability: Ask Inventory before fetching a price.; Return quote: Send the Pricing response back to the caller.; Inventory API (External service): Availability lookup.; Pricing API (External service): Existing quote provider.; availability to inventory: added: GET /availability; quote to pricing: context: GET /quote](diagram.svg)

Solid arrows show authored flow, branches, and retries; dotted open arrows show references. Static evidence kinds remain in the SVG descriptions and layout metadata.

- **availability → inventory: added: GET /availability** — [after: service.tsx:3](https://github.com/pr-flow-fixture/interactions/blob/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/service.tsx#L3-L3)
- **quote → pricing: context: GET /quote** — [before: service.tsx:3](https://github.com/pr-flow-fixture/interactions/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/service.tsx#L3-L3) · [after: service.tsx:4](https://github.com/pr-flow-fixture/interactions/blob/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/service.tsx#L4-L4)
