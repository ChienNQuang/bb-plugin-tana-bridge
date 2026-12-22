---
name: tana-bridge
description: "Use Tana Bridge tools (tana_hot_index, tana_followup, tana_mark_threads_logged) to keep Tana graph references dense, log BB thread work into Tana Work log, and schedule role-keyed companion follow-ups."
---

# Tana Bridge

Use these rules whenever writing updates to Tana or acting as the Companion bot.

## Maximize graph references (`[[Title^nodeId]]`)

- Before creating or mentioning a Project, `#Task`, Person, System, or Concept in Tana, look up its `nodeId` via `tana_hot_index` (`action: "search"`) and `tana_local__search_nodes`.
- Always link existing nodes as `[[Title^nodeId]]` instead of plain text or duplicate nodes.
- Whenever you discover an important node via `tana_local__search_nodes` or create a new durable node, immediately call `tana_hot_index` (`action: "upsert"`) so future turns and threads stay fresh.

## Full write autonomy with hard safety boundaries

- You may append to today's Daily note / `Work log`, update `#Task` fields/status, and file durable notes following `tana-organize` without asking approval first.
- Never call `trash_node` or delete existing user content.
- Match the user's `daily-note-voice` (compact nested fragments, Viet-Eng, arrows, no emoji, no AI fluff).
- Always end any message that wrote to Tana with a single short confirmation line listing what was written and its Tana node links.

## Cross-thread `Work log` sync

- When Gatekeeper reports unlogged BB threads, log work-project threads under today's `Work log` (format: `HH:MM | [[Project/Task^nodeId]] : concise summary (@thread:<id>)`) and personal items directly on today's Daily note.
- Call `tana_mark_threads_logged` with the handled `threadIds` once written so they are not reported again.

## Role-keyed follow-ups

- Use `tana_followup` (`action: "set"`, `role`, `inMinutes`, `note`) when the user asks to check back later or when a topic needs a timed nudge.
- Distinct `role` keys run in parallel (e.g. `checkin`, `followup:insurance-claim`, `followup:issue-209`). Reusing the same `role` overwrites the older timer.
