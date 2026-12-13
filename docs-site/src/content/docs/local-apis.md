---
title: Local APIs
description: How Studio clients connect to Producer, Publisher, and Copydesk.
---

Studio's Connect endpoints run on local Unix sockets. Use the service's installed client and local socket configuration to invoke them. The endpoint paths in the reference identify the RPCs on those sockets.

- **Producer** serves independent pull request reviews. The review service listens at the path selected with `producer review serve --socket`. See the [review service setup](/guides/producer/#review-a-github-draft-pr) and the [Producer reference](/reference/producer/).
- **Publisher** exposes coordinator state and operations to its CLI and dashboard. Each operation declares typed Protobuf requests and responses, and the schema check rejects wildcard payloads. See the [Publisher CLI guide](/guides/publisher/cli/) and the [Publisher reference](/reference/publisher/).
- **Copydesk** connects Neovim to the document host during an activation. See the [Copydesk protocol guide](/guides/copydesk/protocol/) and the [Copydesk reference](/reference/copydesk/).

Producer's execution API exposes typed scheduler snapshots, task records, operator-decision receipts, and approved graph submissions. Clients can request the typed `GetStatus` snapshot with `typed_dashboard: true`. When the daemon advertises `typed_payloads`, clients can submit a graph with a frozen specification through `SubmitApprovedTaskGraph`. Plan-only submissions still use `SubmitTaskGraph`.

Indie reads PR inbox pages and acknowledges individual notices over Publisher’s control socket. It saves each displayed notice in the lead attempt before acknowledging it. Producer owns the retained task-decision query and the project merge-policy override, including its actor and reason.

Publisher’s daemon-independent `publication request` command accepts one binary `PublicationRequest` on standard input and emits one binary `PublicationReceipt` on standard output. The caller supplies its verified head and a stable request ID. After a lost reply, repeat the same request while the branch and publication contract still match. Inspect a known receipt ID even if the branch has moved. Publication state and tracking state are separate. The command uses the same durable journal as `publisher pr publish`.

## Beads request bodies

Producer’s `AccessTaskStore` has typed `update` and `apply` payloads in its `write` oneof. Omit the write for reads. Send `typed_response: true` to receive a typed result. Older clients can still send the original `body` defined by the pinned Beads OpenAPI schema and receive the original response. [Beads OpenAPI schema](https://github.com/lanej/studio/blob/main/indie/vendor/task-runtime/api/beads-1.3.4.yaml)

### Update one bead

With `TASK_STORE_OPERATION_UPDATE`, send the bead ID in `task_id`. In `update`, supply `actor`, a nonempty `operation.patch`, and the three revision and ownership guards from the current bead. Copy the revision as a string and use an empty assignee string for an unassigned bead. If supplied, both force flags must be false. Producer translates the typed payload to Beads’ `UpdateIssueRequest`.

```json
{
  "update": {
    "actor": "studio-operator",
    "operation": {
      "expected_version": "42",
      "expected_status": "open",
      "expected_assignee": "",
      "patch": { "title": "Verify the release checklist" }
    }
  }
}
```

### Apply a Beads batch

With `TASK_STORE_OPERATION_APPLY`, omit `task_id` and supply `apply.actor` and 1–100 ordered `apply.items`. Each item selects one of `create`, `update`, or `dep_add`. A create needs `title`. An update needs `target` and the same `operation` as a single update. Its revision guard requires an existing bead that earlier items in the batch have left untouched. A dependency needs `source`, `target`, and `type`. Dependency references address an existing bead by `id` or an earlier create by `key`. If supplied, `force_id_prefix` and `skip_per_edge_cycle_check` must be false.

```json
{
  "apply": {
    "actor": "studio-operator",
    "items": [
      { "create": { "key": "verify", "title": "Verify the release checklist" } },
      {
        "dep_add": {
          "source": { "key": "verify" },
          "target": { "id": "studio-123" },
          "type": "parent-child"
        }
      }
    ]
  }
}
```

Beads metadata remains an extension point. Its map keys and values belong to the originating integration. Producer’s task fields, guards, batch item variants, and result envelopes are defined in the protobuf contract.
