---
title: Studio documentation
description: Guides and local API references for the Studio collection.
---

Studio brings together tools for interactive coding, managed execution, pull requests, and editor collaboration. [Install the collection](/guides/#install-the-collection) or start with a component guide.

| Component | Where to start |
| --- | --- |
| Indie | [Compare data inline](/guides/indie/#compare-two-series-in-the-conversation), [ask a specialist](/guides/indie/#ask-a-specialist-a-follow-up), or plan a change with [Morris](/guides/indie/guide/#discovery-and-approved-work). [Indie guide](/guides/indie/) |
| Producer | Run approved work and request independent reviews. [Producer guide](/guides/producer/) |
| Publisher | Track pull requests, publish reviews, and coordinate merges. [Publisher guide](/guides/publisher/) |
| Copydesk | Work on Studio documents in Neovim. [Copydesk guide](/guides/copydesk/) |
| Stagehand | Create and manage Git worktrees. [Stagehand guide](/guides/stagehand/) |
| OneSheet | Create source-backed explanations for code reviews. [OneSheet guide](/guides/one-sheet/) |

## Connect API reference

The reference is generated from Studio's Protobuf contracts. It shows the RPC paths, message shapes, and JSON field names used by local clients.

- [Producer API](/reference/producer/)
- [Publisher API](/reference/publisher/)
- [Copydesk API](/reference/copydesk/)

See [Local APIs](/local-apis/) for how each client reaches its service.
