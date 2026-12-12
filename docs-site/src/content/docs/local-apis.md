---
title: Local APIs
description: How Studio clients connect to Producer, Publisher, and Copydesk.
---

Studio's Connect endpoints run on local Unix sockets. Use the service's installed client and local socket configuration to invoke them. The endpoint paths in the reference identify the RPCs on those sockets.

- **Producer** serves independent pull request reviews. The review service listens at the path selected with `producer review serve --socket`. See the [review service setup](/guides/producer/#review-a-github-draft-pr) and the [Producer reference](/reference/producer/).
- **Publisher** exposes coordinator state and operations to its CLI and dashboard. See the [Publisher CLI guide](/guides/publisher/cli/) and the [Publisher reference](/reference/publisher/).
- **Copydesk** connects Neovim to the document host during an activation. See the [Copydesk protocol guide](/guides/copydesk/protocol/) and the [Copydesk reference](/reference/copydesk/).
