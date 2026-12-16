# Studio terminal UI composition

Studio's UI follows the [Sage Midnight design system](https://github.com/lanej/dotfiles/tree/main/design-system) for semantic colors. This document defines **composition and placement**, not a competing palette. Dotfiles authors reusable Pi primitives and semantic mappings; Studio consumes those primitives and retains feature-specific workflow decisions.

## Composition hierarchy

| Level | Defines | Examples | Ownership |
| --- | --- | --- | --- |
| Tokens | Visual meaning, independent of context | foreground, surface, accent, focus, warning, success, danger, spacing | Sage Midnight / active Pi theme |
| Atoms | One perceptual or interactive responsibility | label, value, status marker, divider, choice, key hint | shared Pi components or Studio `components/` |
| Components | Repeated arrangements of atoms | review field, choice group, status matrix, detail section, action bar | shared when reused; capability-specific otherwise |
| Patterns | A recognizable operator task | inspect, browse, review, edit, confirm, answer | owner of the operator workflow |
| Surfaces | Placement and behavior | inline, attached drawer, split pane, full workspace, transient overlay | host and feature adapter |

Do not make a new visual primitive merely to avoid composing existing ones. Move an abstraction into shared Pi components when it is genuinely cross-application; do not modify a vendored snapshot in Studio. Preserve the capability's authority checks independently of display.

## Semantic color contract

Color is not a substitute for a label. A role must convey the same meaning across screens and across visual states.

| Role | Usage | Not usage |
| --- | --- | --- |
| Strong / text | Primary content, action being reviewed | A distinct color for every field |
| Muted | Field labels, supplementary descriptions, hints | Required content at unreadable contrast |
| Accent | Navigation, emphasis, links, structural cues | Generic approval/success |
| Focus / selected | Which choice will receive keyboard input | Whether a request has been approved |
| Warning | Caution, blockers, pending operator attention, or an annotation marker | Every section heading of a confirmation view |
| Success / positive intent | Successful state **or an affirmative action affordance** | Claiming an outcome occurred before submission |
| Error / negative intent | Failure or a clearly negative decision affordance (reject, deny) | Treating the user's rejection as a system failure |
| Border / surfaces | Containment, depth, separation | Decorative framing on every nested element |

Prefer named roles from the active Pi theme. On Sage Midnight the selection/focus treatment is lavender, warning amber, success lichen green, and errors rose. Until Pi exposes a dedicated focus role, focused review choices use its `borderAccent` marker with `selectedBg`; their positive/negative intent colors remain visible at the same time. [Dotfiles #536](https://github.com/lanej/dotfiles/issues/536) tracks a first-class semantic adapter. Never hard-code palette hex values inside a feature panel. Preserve labels and glyphs when colors are unavailable.

## Choose a surface from the task

Choose placement and input behavior based on the operator’s task. Preserve the working context, evidence, and actions the task depends on.

| Task | Surfaces to consider |
| --- | --- |
| Small result, hint, progress, or passive status | Inline or persistent noninteractive status area |
| One question or short edit, relevant to current work | Attached block or drawer adjacent to the composer |
| Browse/compare/inspect while keeping context visible | Split pane, detail pane, or expandable workspace |
| Extended specification, plan, artifact, or document | Full workspace or companion editor |
| Material decision requiring complete evidence | Dedicated review workspace with anchored actions; full viewport when needed |
| Brief interruption that truly blocks unsafe continuation | Transient overlay, with explicit escape and focus restoration |

Decide separately where the view appears and whether it captures input. Explicit blocking consent can require exclusive focus. Reading, browsing, and editing may need simultaneous access to the conversation or another document.

For each new view, state the task, context that must remain visible, whether input must be blocked, available viewport, dismissal/return behavior, and why the surface is appropriate. Preserve drafts, selection, scroll position where useful, and focus on dismissal. Persistent status remains passive; global shortcuts remain opt-in.

## Morris workspace

Indie uses a dedicated workspace by default for Morris decisions, specifications, work breakdowns, and execution handoffs. Attach the work breakdown immediately above the lead input. Grow the drawer upward with its content and leave room for the input. Give decision, specification, and execution handoff screens the full lead viewport for reviewing evidence. Alt+M hides the workspace and returns focus to the conversation. Alt+M reopens the same screen at the selected task or reading position. Keep the native composer mounted so its unsent draft stays available.

Walk through a decision that changes a requirement and splits a task with downstream dependencies. Check whether the operator can see what changed, trace the affected tasks back to their requirements and acceptance criteria, inspect dependencies and verification, and return to the same conversation and draft. Exercise both wide and narrow terminals, including a draft update while a task is selected. Include the transition into approval so the operator can identify the exact graph and delivery obligations being approved.

## Review composition contract

A review should answer, in order: **What will happen? Why is consent needed? What supporting rationale matters? What can I do?**

1. Lead with the action or proposed outcome; supporting context is visually subordinate.
2. Mark a real blocker with warning semantics, not every label with an accent.
3. Separate the evidence from a stable decision/action area. Keep the options and the current gate state visible while evidence scrolls.
4. Use one focus treatment for all choices, independent of whether a choice means approve, deny, or cancel.
5. Style the **intent** of each available action independently from selection and completion: an offered approval may be green, an offered denial rose, and the annotation pathway gets an additional edit marker. Do not claim that a decision completed merely because its action is highlighted.
6. Preserve the full-read gate when consent requires reviewing the complete proposal. Clearly explain when a choice is unavailable.
7. At narrow widths, stack information and actions; do not truncate consent-relevant content. Allow users to navigate by keyboard and mouse without losing their place.
8. At small terminal heights, refuse submission safely and explain the minimum viable viewport.

The [User Approval review](../decision/approval-panel.ts) applies this pattern using [review field and choice atoms](../components/review-content.ts). Its full-viewport presentation remains intentional because the lead is blocked on operator consent; its **content hierarchy and semantics** should not be determined by that presentation choice.

## Acceptance criteria for UI changes

- A review at normal and narrow dimensions preserves content, action options, focus, and any read-before-approve gate.
- Tests verify *meaningful* visible output: which action is primary, warning vs neutral sections, selected choice, current gate, usable errors, dismissal, and focus restoration.
- A no-color/text-only rendering still communicates meaning; semantic roles do not rely on one user's terminal palette.
- Screenshots represent actual rendered terminal output, not hand-drawn mockups, and identify the active theme and geometry.
- Every feature-specific exception to these composition rules documents the user task that requires it.

This is a forward rule, not a claim that all existing Studio panels already comply. Track migrations separately instead of changing unrelated workflows while revising an individual view.
