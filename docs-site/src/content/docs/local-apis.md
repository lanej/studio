---
title: Local APIs
description: How Studio clients connect to Producer, Publisher, and Copydesk.
---

Studio's Connect endpoints run on local Unix sockets. Use the service's installed client and local socket configuration to invoke them. The endpoint paths in the reference identify the RPCs on those sockets.

- **Producer** serves independent pull request reviews. The review service listens at the path selected with `producer review serve --socket`. See the [review service setup](https://github.com/lanej/studio/blob/main/producer/README.md#review-a-github-draft-pr) and the [Producer reference](/reference/producer/).
- **Publisher** exposes coordinator state and operations to its CLI and dashboard. See the [Publisher CLI guide](https://github.com/lanej/studio/blob/main/publisher/docs/cli.md) and the [Publisher reference](/reference/publisher/).
- **Copydesk** connects Neovim to the document host during an activation. See the [Copydesk protocol guide](https://github.com/lanej/studio/blob/main/copydesk/docs/protocol.md) and the [Copydesk reference](/reference/copydesk/).
