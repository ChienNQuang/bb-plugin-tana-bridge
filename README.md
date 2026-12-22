# bb-plugin-tana-bridge

Bidirectional bridge between [BB](https://getbb.app) and **Tana Outliner** (via `bb--mcp-gateway` / `tana_local`).

## What it does

- **Hot-Node Index (SQLite):** continuously caches active Tana `#Project`, `#Task`, `#Person`, `#Study`, and recently edited nodes so agents link existing `[[Title^nodeId]]` references instead of plain text or duplicate nodes.
- **`@Tana` mention provider:** type `@` in any BB composer to search Tana nodes (instant local SQLite + live `tana_local__search_nodes`) and attach the full node Markdown at send time.
- **Turn-1 auto-inject:** pre-fetches up to 3 relevant Tana nodes on a new thread's first message (`message.dispatch` → `configure`, 1.4s timeout, never blocks sends if Tana is closed).
- **Save to Tana & archive:** header button on every thread that asks the agent to log outcomes into Tana (`Work log` / Daily note with `[[Title^nodeId]]` and `@thread:<id>`) and auto-archives the thread when finished.
- **Cross-thread `Work log` tracker:** listens to `thread.idle` and `thread.archived` events across all projects with an idempotent `tana_logged` watermark.
- **Zero-token Gatekeeper & role-keyed follow-ups:** runs every 15 minutes at 0 LLM tokens, blocks during meetings (Meet/Huddle/Zoom) and sleep, distinguishes unread (`lastReadAt < latestAttentionAt`) vs read-no-reply, optionally pulls recent Screenpipe Screen-Only OCR snippets, and wakes the configured Companion thread only on real signal. Distinct follow-up roles run in parallel (`tana_followup` tool / `bb tana-bridge followup`).

## Requirements

- BB `>=0.52` with `tana_local` connected in `bb--mcp-gateway` (`Tana Outliner.app` running locally).
- Optional: Screenpipe running in Screen-Only mode (`--disable-audio`) on `http://127.0.0.1:3030`.

## Install & setup

```bash
bb plugin install https://github.com/ChienNQuang/bb-plugin-tana-bridge.git --yes
bb tana-bridge sync-index
```

To wire a Companion thread (for example inside `bots-sidebar`):

```bash
bb plugin config tana-bridge set companionThreadId <thread-id>
bb plugin config tana-bridge set gatekeeperEnabled true
bb plugin reload tana-bridge
```

## CLI

```bash
bb tana-bridge status
bb tana-bridge sync-index
bb tana-bridge index-search <query>
bb tana-bridge gatekeeper-tick --dry-run --json
bb tana-bridge save-archive <thread-id>
bb tana-bridge followup set --role <role> --in <minutes> --note "<text>"
bb tana-bridge followup list
bb tana-bridge followup cancel <role>
```

See [DESIGN.md](./DESIGN.md) for full architecture and decisions.
