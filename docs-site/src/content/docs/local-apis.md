---
title: Local APIs
description: How Studio clients connect to Producer, Publisher, and Copydesk.
---

Studio's Connect endpoints run on local Unix sockets. Use the service's installed client and local socket configuration to invoke them. The endpoint paths in the reference identify the RPCs on those sockets.

- **Producer** serves independent pull request reviews. The review service listens at the path selected with `producer review serve --socket`. See the [review service setup](/guides/producer/#review-a-github-draft-pr) and the [Producer reference](/reference/producer/).
- **Publisher** exposes coordinator state and operations to its CLI and dashboard. Each operation declares typed Protobuf requests and responses, and the schema check rejects wildcard payloads. See the [Publisher CLI guide](/guides/publisher/cli/) and the [Publisher reference](/reference/publisher/).
- **Copydesk** connects Neovim to the document host during an activation. See the [Copydesk protocol guide](/guides/copydesk/protocol/) and the [Copydesk reference](/reference/copydesk/).

## Beads request bodies

Producer’s `AccessTaskStore` forwards Beads JSON for two write operations. Send the operation and address in the RPC fields and put the Beads payload in `body`. Omit `body` for reads. The [pinned Beads OpenAPI schema](https://github.com/lanej/studio/blob/main/indie/vendor/task-runtime/api/beads-1.3.4.yaml) defines the full payloads. Producer requires the guards below in addition to the upstream fields.

### Update one bead

With `TASK_STORE_OPERATION_UPDATE`, send the bead ID in `task_id`. The body follows Beads’ `UpdateIssueRequest` and its `IssuePatchBody`. Supply `actor`, a nonempty `patch`, and `expected_version`, `expected_status`, and `expected_assignee` from the current bead. Copy the revision as a string and use an empty assignee string for an unassigned bead. If supplied, both `force_close_policy` and `force_assignee_transfer` must be false.

```json
{
  "actor": "studio-operator",
  "expected_version": "42",
  "expected_status": "open",
  "expected_assignee": "",
  "patch": { "title": "Verify the release checklist" }
}
```

### Apply a Beads batch

With `TASK_STORE_OPERATION_APPLY`, omit `task_id`. The body follows Beads’ `ApplyBatchRequest`. Supply `actor` and 1–100 ordered `items`. Producer accepts `create`, `update`, and `dep_add`, each with its matching payload member. A create needs `title`. An update needs `target`, a nonempty `patch`, and the same guards as a single update. Its revision guard requires an existing bead that earlier items in the batch have left untouched. A dependency needs `source`, `target`, and `type`. Dependency references address an existing bead by `id` or an earlier create by `key`. If supplied, `force_id_prefix` and `skip_per_edge_cycle_check` must be false.

```json
{
  "actor": "studio-operator",
  "items": [
    {
      "kind": "create",
      "create": { "key": "verify", "title": "Verify the release checklist" }
    },
    {
      "kind": "dep_add",
      "dep_add": {
        "source": { "key": "verify" },
        "target": { "id": "studio-123" },
        "type": "parent-child"
      }
    }
  ]
}
```
