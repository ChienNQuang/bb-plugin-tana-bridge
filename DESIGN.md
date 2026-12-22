# TLDR

- Build a local BB plugin **`tana-bridge`** (`bb-plugin-tana-bridge`) + install **`bots-sidebar`** to turn BB + Tana into a proactive personal companion without adding a second Markdown store.
- **Read context (#1):** Pull MCP (`tana_local`, Notion Calendar, Slack, Gmail) + BB threads + **Screenpipe Screen-Only** (`--disable-audio`, 30–60s interval, Apple Vision OCR). Audio stability on Bluetooth + clamshell is handled by the installed **`mic-guard`** LaunchAgent.
- **Trigger & pacing (#2):** Zero-token **Gatekeeper** (`bb.background.schedule` every 15 min inside `tana-bridge`) blocks during meetings/sleep, distinguishes unread (`lastReadAt < latestAttentionAt`) vs forgotten reply (`lastReadAt >= latestAttentionAt`), and wakes the Companion thread only on real signal. Companion can also schedule parallel **role-keyed follow-ups** (`bb tana-bridge followup ...`).
- **Voice & rooms (#3):** **`bots-sidebar`** separates threads by role/responsibility (Companion, Study Coach 21h, etc.). Voice learns directly from `bb memory` (`conversation-register-may-tao` v3 + `daily-note-voice`): `m/t`, short Viet-Eng chat style, no rigid formula, no cringe banter.
- **Write-back (#4):** Companion has full write autonomy on Tana (Work log, Daily note, `#Task`, `tana-organize`), never calls `trash_node`, maximizes `[[Title^nodeId]]` via a **continuously refreshed Hot-Node Index** in SQLite + live `search_nodes`, and reports a 1-line link summary after writes.
- **Cross-thread sync (#5):**
  - **Inbound (Tana → new BB thread):** `tana-bridge` pre-fetches top 3 Tana notes on Turn 1 (`message.dispatch` → `configure`), provides `@Tana` composer mentions (`bb.ui.registerMentionProvider`), and adds a **"Save to Tana & archive"** button in every thread header.
  - **Outbound (BB threads → Companion & Tana `Work log`):** `tana-bridge` tracks `thread.idle` / `thread.archived` events in SQLite (idempotent watermark per thread) so Companion knows what finished and logs it to `Work log` on Tana.

# Background

- Knowledge base lives in **Tana Outliner** (daily notes with `Work log`, `#Task`, `#Project`, PARA + CODE tree, Study Plan).
- BB already runs `tana_local` (`http://127.0.0.1:8262/mcp`, reachable in ~135ms via `bb mcp-gateway call`) and `tana_remote`, `memory@0.2.0` (28 ported Claude memories, provider-native memory disabled), push notifications (`activeDeviceFirst: true`), and one fixed 21h `kb-study` automation.
- Existing BB second-brain plugins assume Markdown folders or external backends (Wiki, Obsidian at Home, Lobu, Noema); none target Tana.
- Screenpipe was previously stopped due to GPU burn, and macOS CoreAudio Process Taps conflicted with Bluetooth headsets during Meet/Huddle calls.

# Goals

- Companion tracks live work + personal context across Tana, BB threads, Calendar/Slack/Gmail, and active computer usage without GPU burn or meeting audio drops.
- Proactive check-ins feel natural and pull a reply without spamming during meetings or sleep.
- Short chat replies automatically keep Tana current with high graph density (`[[Title^nodeId]]`) and intact structure.
- Work done in any BB thread flows back to Companion and Tana `Work log`, while new BB threads automatically start with relevant Tana context.

# Requirements

- User
  - Separate chat rooms per role/responsibility (Companion, Study Coach, etc.)
  - Companion messages match user's actual texting voice (`m/t`, concise Viet-Eng, no rigid templates)
  - Never lose mic/speakers during Google Meet or Slack Huddle (including Bluetooth + clamshell mode)
  - One-click "Save to Tana & archive" from any BB thread header
  - `@` mention any Tana node in any BB composer to attach its full content
- Companion Agent
  - Full write autonomy on Tana (create, edit, move, update `#Task`) with hard ban on `trash_node`
  - Maximize `[[Title^nodeId]]` references using both Hot-Node Index and live `search_nodes`
  - Report a 1-line link summary after every Tana write
  - Schedule multiple parallel follow-ups with distinct roles (same role overwrites)
- System (`tana-bridge` + `mic-guard` + Screenpipe)
  - Gatekeeper runs at 0 LLM tokens; suppresses pings during meetings and sleep
  - Distinguish unread (`lastReadAt < latestAttentionAt`) vs read-but-unreplied (`lastReadAt >= latestAttentionAt`)
  - Refresh Hot-Node Index periodically and immediately on every Tana search/write
  - Track BB thread completion/archive idempotently (`lastSyncedAt` watermark) so `Work log` never duplicates
  - Inject top matching Tana notes into Turn 1 of new BB threads within a strict 1.5s latency budget

# Components

- **`mic-guard` (installed):** Swift CoreAudio + IOKit LaunchAgent (`~/.local/bin/mic-guard`) enforcing mic priority `USB → MacBook (lid open) → iPhone Continuity (clamshell) → Bluetooth fallback + English alert`
- **`bots-sidebar` (BB community plugin):** Sidebar grouping of real BB threads by named bot/role with per-bot instructions and memory
- **`tana-bridge` (new local BB plugin, `bb-plugin-tana-bridge`):** Core backend + frontend plugin owning Hot-Node Index, `@Tana` mention provider, Turn-1 Tana injection, thread header "Save to Tana & archive" action, cross-thread watermark tracker, Gatekeeper scheduler, and role-keyed follow-up queue
- **Screenpipe (Screen-Only):** Local OCR daemon with audio/Whisper disabled (`--disable-audio`, low FPS, Apple Vision OCR) queried by Gatekeeper on `http://127.0.0.1:3030`
- **Tana Outliner (`tana_local` via `bb mcp-gateway`):** Single source of truth for knowledge, `Work log`, daily notes, and `#Task`

# Design

## System flow

```mermaid
flowchart TD
  SP["Screenpipe (Screen-Only)"] --> GK["tana-bridge Gatekeeper (0 token, 15m)"]
  TH["Other BB Threads (idle/archived)"] --> GK
  MAC["Mac State (mic active / idle / activeChannels)"] --> GK
  TANA["Tana Outliner (tana_local via mcp-gateway)"] <--> IDX["SQLite Hot-Node Index (continuous refresh)"]
  IDX --> GK
  GK -->|"Real signal only"| COMP["Bots Sidebar: Companion Thread"]
  COMP -->|"Full autonomy (no trash) + [[Title^nodeId]]"| TANA
  COMP -->|"Schedule role-keyed follow-up"| GK
  IDX -->|"Turn-1 inject + @Tana mention"| NEW["Any New BB Thread"]
  NEW -->|"Header button: Save to Tana & archive"| TANA
```

## SQLite schema (`bb.storage.database()` inside `tana-bridge`)

- `hot_nodes(id TEXT PRIMARY KEY, name TEXT, aliases TEXT, tags TEXT, breadcrumb TEXT, doc_type TEXT, updated_at INTEGER, source TEXT)`
  - Refreshed every 30 min by scanning active `#Project`, open `#Task`, recently edited nodes (`edited: { last: 7 }`), and top-level PARA nodes via `bb mcp-gateway call tana_local__search_nodes`.
  - Updated immediately whenever `@Tana` search, Turn-1 pre-fetch, or CLI/tool `tana_index_upsert` returns nodes.
- `thread_sync(thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, last_synced_at INTEGER, last_status TEXT, tana_logged INTEGER)`
  - Populated by `bb.events.on("thread.idle")` and `bb.events.on("thread.archived")` (excluding the Companion thread itself and hidden threads).
  - Gatekeeper reads rows where `tana_logged = 0`, fetches `bb.sdk.threads.output({ threadId })`, includes compact summaries in the Companion wake-up payload, and marks synced once Companion logs them.
- `followups(role TEXT PRIMARY KEY, thread_id TEXT, due_at INTEGER, prompt TEXT, created_at INTEGER)`
  - Keyed by `role`: scheduling a new follow-up with the same `role` replaces it; distinct roles run in parallel.
  - Checked every 1 min by a lightweight `bb.background.schedule` (still gated by meeting/sleep checks unless marked urgent).
- `turn1_context_cache` (in-memory `Map<threadId, { summary: string, createdAt: number }>`)
  - Populated by `bb.experimental_hooks.on("message.dispatch")` on `attempt === "start-turn"` (max 1.5s timeout; searches Hot-Node Index first, falls back to `tana_local__search_nodes`).
  - Consumed synchronously by `bb.agents.configure` to append up to 3 relevant Tana notes (title, `nodeId`, short snippet) as read-only reference data on Turn 1.

## Gatekeeper rules (0-token script inside `tana-bridge`)

- **Meeting check (hard block):**
  - Check if any real audio input stream is currently running on macOS (`kAudioDevicePropertyDeviceIsRunningSomewhere` via tiny helper or active process/window check for Google Meet / Slack Huddle / Zoom). If in a meeting → skip ping (defer due follow-ups until meeting ends).
- **Sleep / away check (hard block):**
  - Check macOS HID idle seconds (`ioreg -c IOHIDSystem`) AND `bb push-notifications status --json` (`activeChannels`).
  - If Mac idle > 30 min AND `activeChannels` is empty AND local hour is in sleep window (default `00:30–07:30`, configurable in plugin settings) → skip ping.
- **Unread vs forgotten-reply state (passed to Companion):**
  - Read Companion thread via `bb.sdk.threads.get({ threadId })`:
    - `lastReadAt < latestAttentionAt` → `state: "unread"` (user hasn't seen last message; only re-ping if urgent/due follow-up or user just became active again after a long gap).
    - `lastReadAt >= latestAttentionAt` (and last message is from assistant) → `state: "read_no_reply"` (user saw it and forgot/skipped; Companion can follow up or pivot naturally).
- **Signal sources bundled when waking Companion:**
  - Unlogged completed/archived BB threads (`thread_sync` where `tana_logged = 0`).
  - Due `followups` rows.
  - Recent Screenpipe OCR window summary (if `http://127.0.0.1:3030/search` responds; graceful no-op if Screenpipe is off).
  - Compact Hot-Node Index slice (active projects, open `#Task`s, key people).

## `tana-bridge` surfaces

- **Mention provider (`bb.ui.registerMentionProvider`):**
  - Trigger `@`, label `Tana`.
  - `search(query)` checks SQLite `hot_nodes` immediately (<5ms) + queries `tana_local__search_nodes` (within 2s time box, abortable via `experimental_signal`), upserts hits into `hot_nodes`.
  - `resolve(nodeId)` calls `tana_local__read_node` (`maxDepth: 4`) and attaches node Markdown + `nodeId` as agent context.
- **Thread header action (`app.slots.experimental_threadAction`, `placement: "header"`):**
  - Label `"Save to Tana & archive"` (icon `Archive` / `Bookmark`).
  - Calls plugin RPC `saveAndArchive({ threadId })` → sends a concise prompt to that thread instructing it to summarize key outcomes/work log into Tana (using Hot-Node Index + `tana_local`, respecting `daily-note-voice` and `tana-organize`), then listens for `thread.idle` to automatically archive the thread.
- **Agent tools (`bb.agents.registerTool`) & CLI (`bb tana-bridge`):**
  - `tana_hot_index`: read/search/upsert the Hot-Node Index (`query`, `refresh`, `upsert`).
  - `tana_followup`: schedule/list/cancel role-keyed follow-ups (`role`, `inMinutes`, `note`).
  - `tana_mark_threads_logged`: mark BB thread IDs as logged in `Work log` (`threadIds[]`).
  - `bb tana-bridge status | sync-index | gatekeeper-tick | followup ...` for CLI debugging and testing.
- **Settings (`bb.settings`):**
  - `companionThreadId`: target thread ID inside `Bots Sidebar` (empty = Gatekeeper pauses waking Companion until configured).
  - `screenpipeUrl`: default `http://127.0.0.1:3030`.
  - `gatekeeperEnabled`: boolean (default `false` until Companion thread is set and tested).
  - `sleepStartHour` / `sleepEndHour`: defaults `0` / `7`.
  - `turn1InjectEnabled`: boolean (default `true`).

# Considerations

- **P0: Screenpipe Screen-Only vs Hybrid fallback**
  - `⌚` Decision from #1: test Screenpipe with `--disable-audio` and low FPS first; switch to Hybrid (lightweight app/URL/idle daemon + on-demand snapshot) if GPU/battery draw stays noticeable or sensitive browser tabs cannot be cleanly excluded.
- **P1: `tana_local` availability when Tana desktop is closed**
  - Problem: `tana_local` listens on `127.0.0.1:8262` only while `Tana Outliner.app` is running.
  - Mitigation: `tana-bridge` reads from cached SQLite `hot_nodes` gracefully when `tana_local` is unreachable, and degrades Turn-1 injection to a no-op instead of blocking message dispatch.
- **P2: Multi-role bots beyond Companion + Study Coach**
  - `❓` Trigger: once Companion + Study Coach run smoothly for 1 week in `Bots Sidebar`, decide whether to split work-log / review / personal finance into separate bots or keep them inside Companion.
