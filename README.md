# bb-plugin-tana-bridge

Bidirectional bridge between [BB](https://getbb.app) and **Tana Outliner** (via `bb--mcp-gateway` / `tana_local`).

## What it does

- **Hot-Node Index (SQLite):** continuously caches active Tana `#Project`, `#Task`, `#Person`, `#Study`, and recently edited nodes so agents link existing `[[Title^nodeId]]` references instead of plain text or duplicate nodes.
- **`@Tana` mention provider:** type `@` in any BB composer to search Tana nodes (instant local SQLite + live `tana_local__search_nodes`) and attach the full node Markdown at send time.
- **Automatic context** selects up to three relevant local notes when a visible turn starts. It skips weak matches and makes no network requests during dispatch. BB applies new instructions when it constructs a provider session. A running session may retain older context.
- **Save to Tana & archive:** header button on every thread that asks the agent to log outcomes into Tana (`Work log` / Daily note with `[[Title^nodeId]]` and `@thread:<id>`) and auto-archives the thread when finished.
- **Cross-thread `Work log` tracker:** listens to `thread.idle` and `thread.archived` events across all projects with an idempotent `tana_logged` watermark.
- **Zero-token Gatekeeper & role-keyed follow-ups:** runs every 15 minutes at 0 LLM tokens, blocks during meetings (Meet/Huddle/Zoom) and sleep, distinguishes unread (`lastReadAt < latestAttentionAt`) vs read-no-reply, optionally pulls recent Screenpipe Screen-Only OCR snippets, and wakes the configured Companion thread only on real signal. Distinct follow-up roles run in parallel (`tana_followup` tool / `bb tana-bridge followup`).

## Automatic context

Use `bb tana-bridge preview-context "example prompt" --json` to inspect matches and local timing without changing a thread. The preview scores one message. It does not read a thread's earlier context.

The plugin matches titles and aliases, then uses status, links and recent Daily mentions to rank them. A short follow-up without a new match keeps the existing suggestions. The plugin stores up to 256 thread selections as node IDs. BB supplies instructions when it builds a provider session. A running session can keep its original suggestions after a topic change.

The graph refresh runs twice an hour. Run `bb tana-bridge sync-context` to refresh now. If Tana is offline, the plugin keeps the last successful local snapshot. The snapshot contains selected titles, paths, tags, links and status. Treat it as private data.

- `turn1InjectEnabled` controls automatic suggestions.
- `passiveGraphEnabled` controls the background graph index. Turn it off to use only the Hot-Node Index.
- `passiveExcludedNodeIds` takes comma-separated IDs. The graph skips these nodes and filters descendants and references it can identify. The older Hot-Node Index has limited ancestry data. Automatic filters cannot identify every sensitive note.

Reload the plugin after changing settings. To test the current source, run `npm run typecheck`, `bb plugin build`, then `npm test`. The integration tests use the built server.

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
bb tana-bridge sync-context
bb tana-bridge preview-context "My highest priority tasks" --json
bb tana-bridge index-search <query>
bb tana-bridge gatekeeper-tick --dry-run --json
bb tana-bridge save-archive <thread-id>
bb tana-bridge followup set --role <role> --in <minutes> --note "<text>"
bb tana-bridge followup list
bb tana-bridge followup cancel <role>
```

See [DESIGN.md](./DESIGN.md) for full architecture and decisions.
