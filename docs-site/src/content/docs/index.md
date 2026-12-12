---
title: Studio documentation
description: Guides and local API references for the Studio collection.
---

Studio brings together tools for interactive coding, managed execution, pull requests, and editor collaboration. Start with the guide for the component you want to use.

| Component | Where to start |
| --- | --- |
| Indie | Open an interactive coding and planning session. [Indie guide](https://github.com/lanej/studio/blob/main/indie/README.md) |
| Producer | Run approved work and request independent reviews. [Producer guide](https://github.com/lanej/studio/blob/main/producer/README.md) |
| Publisher | Track pull requests, publish reviews, and coordinate merges. [Publisher guide](https://github.com/lanej/studio/blob/main/publisher/README.md) |
| Copydesk | Work on Studio documents in Neovim. [Copydesk guide](https://github.com/lanej/studio/blob/main/copydesk/README.md) |
| Stagehand | Inspect and operate supported local services. [Stagehand guide](https://github.com/lanej/studio/blob/main/stagehand/README.md) |
| OneSheet | Create source-backed explanations for code reviews. [OneSheet guide](https://github.com/lanej/studio/blob/main/one-sheet/README.md) |

## Connect API reference

The reference is generated from Studio's Protobuf contracts. It shows the RPC paths, message shapes, and JSON field names used by local clients.

- [Producer API](/reference/producer/)
- [Publisher API](/reference/publisher/)
- [Copydesk API](/reference/copydesk/)

See [Local APIs](/local-apis/) for how each client reaches its service.
