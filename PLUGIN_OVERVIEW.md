# Tana Bridge

Connect BB threads directly to your local **Tana Outliner** workspace (`tana_local` via BB MCP Gateway) without maintaining a second Markdown knowledge base.

## Features

- **Hot-Node Index:** keeps active Tana projects, tasks, people, and recent notes cached in SQLite and refreshed continuously so agents link `[[Title^nodeId]]` reliably.
- **`@Tana` mentions:** reference any Tana node from any BB composer.
- **Turn-1 context injection:** automatically surfaces up to 3 matching Tana notes on a new thread's first turn.
- **Save to Tana & archive:** one-click header button to summarize a thread into Tana and archive it once done.
- **Gatekeeper & role-keyed follow-ups:** 0-token check-in scheduler that respects meetings, sleep hours, and thread read state (`lastReadAt`), plus parallel follow-up timers by role.
