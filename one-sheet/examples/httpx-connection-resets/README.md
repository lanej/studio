# HTTPX explanation experiment

A fresh author used the CLI under its earlier `pr-flow` name to explain [HTTPX #3673](https://github.com/encode/httpx/pull/3673), and a separate reviewer checked the source, queries and rendered diagrams. Reference context helped reconstruct the server callback handoff; inherited client wiring still required source inspection. The explanation does not establish runtime dispatch or successful connection reuse.

![HTTPX reset explanation with syntax-highlighted inline references](repeat-experiment/inline-syntax/preview-782.png)

[526px preview](repeat-experiment/inline-syntax/preview-526.png)

The complete experiment outputs are preserved on the `evidence/pr-flow-reference-context` branch and linked below at their immutable commit. They include real before/after captures, actual query responses, authored stories, SVGs, layout metadata and review notes. These generated artifacts are separate from the implementation diff.

- [Initial schema-4 baseline](https://github.com/lanej/one-sheet/blob/fa3f4b8834df44371ff6084eedd456d86379ca1d/examples/httpx-connection-resets/README.md).
- [Schema-5 remediation replay](https://github.com/lanej/one-sheet/blob/fa3f4b8834df44371ff6084eedd456d86379ca1d/examples/httpx-connection-resets/remediation/README.md).
- [Repeated fresh-author walkthrough](https://github.com/lanej/one-sheet/blob/fa3f4b8834df44371ff6084eedd456d86379ca1d/examples/httpx-connection-resets/repeat-experiment/walkthrough.md) and [independent review](https://github.com/lanej/one-sheet/blob/fa3f4b8834df44371ff6084eedd456d86379ca1d/examples/httpx-connection-resets/repeat-experiment/review.md).
- [Inline syntax SVGs, citations and unchanged-layout comparison](https://github.com/lanej/one-sheet/blob/fa3f4b8834df44371ff6084eedd456d86379ca1d/examples/httpx-connection-resets/repeat-experiment/inline-syntax/README.md).
- [Final captured analysis](https://github.com/lanej/one-sheet/blob/fa3f4b8834df44371ff6084eedd456d86379ca1d/examples/httpx-connection-resets/remediation/analysis-v5/analysis.json).
