![typescript: supplied value changes; Entry point: Changes the value supplied to the helper. Callback target remains unresolved.; Helper: Returns the supplied value.; main.ts:3–6: Agent-supplied excerpt, after main.ts:3–6: export const run = (callback: () =&gt; void): number =&gt; {     callback();     return helper(2); };](diagram.svg)

GitHub: [main.ts:3–6](https://github.com/pr-flow-fixture/typescript/blob/a5df3c3788542fb50327efa7f01592476b77e9c1/main.ts#L3-L6)

Excerpt text is agent-supplied; source references and ranges are validated, not literal agreement with the source.

<details>
<summary>Supporting source references</summary>

- **Entry point** — [before: main.ts:3](https://github.com/pr-flow-fixture/typescript/blob/b8506f8d3114a1aa9bd8eb38ef5e31d2e36f4d3c/main.ts#L3-L6) · [after: main.ts:3](https://github.com/pr-flow-fixture/typescript/blob/a5df3c3788542fb50327efa7f01592476b77e9c1/main.ts#L3-L6) · [before: main.ts:4](https://github.com/pr-flow-fixture/typescript/blob/b8506f8d3114a1aa9bd8eb38ef5e31d2e36f4d3c/main.ts#L4-L4) · [after: main.ts:4](https://github.com/pr-flow-fixture/typescript/blob/a5df3c3788542fb50327efa7f01592476b77e9c1/main.ts#L4-L4)
- **Helper** — [before: helper.ts:1](https://github.com/pr-flow-fixture/typescript/blob/b8506f8d3114a1aa9bd8eb38ef5e31d2e36f4d3c/helper.ts#L1-L1) · [after: helper.ts:1](https://github.com/pr-flow-fixture/typescript/blob/a5df3c3788542fb50327efa7f01592476b77e9c1/helper.ts#L1-L1)

</details>
