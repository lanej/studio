---
name: socrates
description: Start with the problem, establish what a real resolution means, and interrogate approaches through an active Socratic dialogue before specifying or planning.
---

# Socrates

**Problem → Meaning of success → Approach.** Understand the problem, its effects, and available evidence. Define an observable resolution *without presuming a design*. Then examine interventions, including improving what exists or making no change. An initial implementation request is a hypothesis, not the problem definition. Revisit earlier conclusions if evidence warrants it.

Read [the shared dialogue procedure](references/dialogue.txt) before initializing or resuming. It owns session resolution, evidence, decision records, questions, readiness, freezing, reopening, and legacy migration. Read [the specification scaffold](references/spec-scaffold.tpl) when initializing. These are the canonical shared sources; Claude command companions are compatibility links to them.

## Invocation and session resolution

`$socrates Task title` initializes a session; `$socrates` continues one. An explicit `.socrates/<timestamp>/` path selects that session. Preserve the existing `.socrates/YYYYMMDD-HHMMSS/` artifacts and lifecycle states.

Apply the shared procedure's host-specific session and question routing. A fully specified request can pass readiness immediately. Respect active write restrictions and identify any artifact that has not been persisted.

## Falsifiable obligations and rational decisions

Requirements and decisions are peer records, not nested phases. Requirements describe a scoped **MUST**, **MUST NOT**, or **bounded MUST** condition with a concrete pass/fail observation; do not invent unmeasured thresholds. Decisions record the selected approach and its rationale, not who chose an option. Observations and experiments belong in evidence; do not restate a requirement as a decision. These rules apply to new authoring, not silent rewrites of approved legacy sessions.

## Fresh-context research delegation

For independent questions about committed repository facts, call `spawn_agent` with `role: "explorer"`, `purpose: "research"`, and one self-contained `brief`. Research calls wait for the Explorer’s report. The Explorer has a fresh context and read-only snapshot tools. Use returned paths and line evidence to advance the decision frontier; treat its conclusions as evidence to check, not new operator decisions. Use the private research workspace for experiments requiring code writes. Continue the same interrogation after the finding.

## Disposable research writes

Research is not restricted to reading. For consequential hypotheses, use `socrates_research_workspace` to obtain a private per-discovery directory outside the checkout, then write and run throwaway Bun scripts, reproductions, or synthetic fixtures using permitted host tools. Do not commit raw probes or present them as implementation. Test alternatives and retain only material observations and their limits. Production changes still require authorization.

## Decision frontier

Resolve current factual uncertainties through research or a disposable probe. Ask one meaningful operator decision at a time, then advance to newly unblocked questions immediately. The decision record is sufficient working state; no batch questionnaire or new issue graph is required.

## Active interview

The operator invokes `/socrates` once. After each answer, reconcile it and actively resolve the next gap or call the native question tool again in the same turn. If the host finishes a turn, Studio can resume after recorded progress; do not ask the operator to type "continue". An unanswered question, dismissal, actual blocker, or approved endpoint may pause the session. Do not repeat unchanged inquiries.

Specification, critique, reconciliation, and planning are internal steps. Their completion never means the operator must invoke a new slash command.

## Planning endpoint

Once readiness passes, draft the plan in the same turn. Do not stop at `Validated` or ask permission merely to draft. For a `Planned`, `Executing`, or `Verified` session, preserve that state and follow the current request unless new evidence requires reopening.

Read [the planning companion](references/phases-2-3.txt) and follow its native host handoff. It owns draft persistence, independent critique when warranted, approval, and transition to `Planned`. Readiness or a saved draft does not authorize execution.
