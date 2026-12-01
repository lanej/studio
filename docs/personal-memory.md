# Personal memory

Enable personal memory in the Studio configuration and start a new lead session.

```toml
[personalMemory]
enabled = true
```

Studio can learn durable details during ordinary conversation, including preferences, ways of working, and things you learn. It can recall those details in a later session when a similar situation comes up. Use `/memory` to inspect saved notes or ask the lead to correct or forget a detail. Project conventions belong in the repository's `AGENTS.md` and project docs.

Studio keeps one owner-only personal memory store shared across projects and model profiles. Its files live under `studio-personal-memory/` in the local Pi data directory. Background learning sends a bounded window of recent user messages and assistant replies, along with the current personal notes to the active model provider. The model decides what could help in a future session and records the conditions that make it relevant. Use `/memory` to check what it learned. Automatic learning handles corrections during its regular review. Saved daily lead sessions can use memory. Managed tasks and workers skip it. A lead started with `--no-session` never loads it. The transcript archive is separate from the personal store.

The `/memory` summary reports cumulative background request and token counts by provider and model. It counts calls even when no note is saved and indicates requests without reported usage. Foreground turns have their own accounting. These totals describe model usage rather than billing. Studio stores them in a separate `usage.db` alongside the personal store and imports existing totals from Hermes once.

By default, extraction uses the lead's active model. To use Terra for background extraction, add `model = "gpt-6.1-terra"` under `[personalMemory]`. Studio requires a reasoning-capable model on the lead's active provider, API, and endpoint, and selects Pi’s low reasoning level using the provider’s model mapping. When the configured model is unavailable there, Studio skips extraction and reports the problem. Foreground turns continue using the lead's selected model.
