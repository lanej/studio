# Personal memory

Enable personal memory in the Studio configuration and start a new lead session.

```toml
[personalMemory]
enabled = true
```

Studio can learn durable details during ordinary conversation, including preferences, ways of working, and things you learn. It can recall those details in a later session when a similar situation comes up. Use `/memory` to inspect saved notes or ask the lead to correct or forget a detail. Project conventions belong in the repository's `AGENTS.md` and project docs.

After an automatic review changes your notes, the terminal shows a short diff under **💾 Memory updated**. A minus sign marks the previous text and a plus sign marks the new text. A single changed word appears inline as `old → new` with the surrounding text shown once. Larger edits keep separate rows. Duplicate and rejected writes stay quiet. Use `/memory changes` to read the full diff for the most recent review that changed a note in this session. The diff stays in memory and clears when the lead reloads or restarts. RPC clients receive only the heading and can request the details explicitly.

Studio keeps one owner-only personal memory store shared across projects and model profiles. Its files live under `studio-personal-memory/` in the local Pi data directory. Background learning sends a bounded window of recent user messages and assistant replies, along with the current personal notes to the selected extraction provider. The model decides what could help in a future session and records the conditions that make it relevant. Use `/memory` to check what it learned. Automatic learning handles corrections during its regular review. Saved daily lead sessions can use memory. Managed tasks and workers skip it. A lead started with `--no-session` never loads it. The transcript archive is separate from the personal store.

The `/memory` summary shows the effective extraction provider, model and reasoning, any selection problem, the last extraction failure in this session, and cumulative background request and token counts by provider and model. A successful extraction clears the last failure. Usage counts calls even when no note is saved and indicates requests without reported usage. Studio stores these totals in a separate `usage.db` alongside the personal store and imports existing totals from Hermes once.

Reported extraction usage from a saved lead also appears in that session’s `/session` statistics and footer, alongside foreground usage. The session that started the extraction owns its usage even if another lead session is active when the request finishes. These extraction totals overlap with `/memory` and describe model usage. Adding the two views together would count the same extraction twice.

## Extraction model

Add an optional memory assignment beside the existing lead, worker, reviewer and explorer assignments in your global Studio profile. It uses the same provider, model and reasoning schema. For example, after registering and authenticating the selected provider in Pi:

```toml
[profile.memory]
provider = "openai-codex"
model = "gpt-6.1-terra"
reasoning = "low"
```

This assignment uses its own registered provider, API, endpoint and credentials and remains unchanged when you switch the lead model. With personal memory enabled, a saved Indie lead refuses to start if the assigned model is missing from Pi’s model registry or the assignment uses an unsupported endpoint or reasoning level. The error names the config file and setting. Use Indie’s config command or Pi’s model listing to repair the assignment. Guarded activation can still restore a checkpointed lead and its draft. A missing credential pauses extraction with a warning so you can still sign in through Pi. Studio never substitutes another model or provider. Set `reasoning = "off"` for a nonreasoning model. Extraction uses direct requests and does not allocate a worker or start an interactive agent session.

Without `profile.memory`, extraction uses the lead's active model and Pi’s low reasoning level, clamped to a level the model supports and translated through the provider’s model mapping. Nonreasoning models keep reasoning off. Extraction ignores the selected model’s sampling overrides so they cannot replace its model or reasoning choice; foreground requests retain their existing settings.

Existing `personalMemory.model` configurations keep their behavior when `profile.memory` is absent: the selected model must support low reasoning on the lead's active provider, API, and endpoint, or extraction pauses. An explicit `profile.memory` takes precedence over that legacy model-only setting. To migrate, add the complete memory assignment to your existing profile and remove `personalMemory.model`. Configuration changes apply to a new lead session.

Background learning uses direct requests only. If a request fails, its warning reports the direct failure and states that subprocess fallback is disabled. No child model request is attempted. Correct the selected model/provider or the Studio `profile.memory` assignment; Hermes’s `llmModelOverride` and fallback-model settings do not control Studio extraction.
