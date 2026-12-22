import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  formatBreadcrumb,
  formatTags,
  tanaFirstWorkspaceId,
  tanaListTags,
  tanaReadNode,
  tanaSearchNodes,
  type TanaSearchNode,
} from "./lib/tana-client.js";
import {
  detectActiveMeeting,
  fetchRecentScreenpipeOcr,
  getActivePushChannels,
  getMacIdleSeconds,
  isInSleepWindow,
  type ScreenpipeSnippet,
} from "./lib/gatekeeper.js";

const hotNodeSchema = z.object({
  id: z.string(),
  name: z.string(),
  aliases: z.string(),
  tags: z.string(),
  breadcrumb: z.string(),
  docType: z.string(),
  updatedAt: z.number(),
  source: z.string(),
});
export type HotNode = z.infer<typeof hotNodeSchema>;

const threadSyncSchema = z.object({
  threadId: z.string(),
  projectId: z.string(),
  title: z.string(),
  lastSyncedAt: z.number(),
  lastStatus: z.string(),
  tanaLogged: z.boolean(),
});
export type ThreadSyncRow = z.infer<typeof threadSyncSchema>;

const followupSchema = z.object({
  role: z.string(),
  threadId: z.string(),
  dueAt: z.number(),
  note: z.string(),
  createdAt: z.number(),
});
export type FollowupRow = z.infer<typeof followupSchema>;

const gatekeeperReportSchema = z.object({
  blockedReason: z.string().nullable(),
  inMeeting: z.boolean(),
  meetingReason: z.string().nullable(),
  macIdleSeconds: z.number().nullable(),
  activeChannels: z.array(z.string()),
  companionReplyState: z.enum(["unknown", "unread", "read_no_reply", "not_configured"]),
  unloggedThreadCount: z.number(),
  dueFollowupCount: z.number(),
  screenpipeCount: z.number().nullable(),
  wokeCompanion: z.boolean(),
});
export type GatekeeperReport = z.infer<typeof gatekeeperReportSchema>;

export const rpcContract = defineRpcContract({
  dashboard_status: {
    input: z.null(),
    output: z.object({
      hotNodeCount: z.number(),
      hotNodes: z.array(hotNodeSchema),
      unloggedThreads: z.array(threadSyncSchema),
      followups: z.array(followupSchema),
      companionThreadId: z.string(),
      gatekeeperEnabled: z.boolean(),
      turn1InjectEnabled: z.boolean(),
      lastIndexRefreshAt: z.number().nullable(),
    }),
  },
  index_search: {
    input: z.object({ query: z.string().max(200) }),
    output: z.object({ nodes: z.array(hotNodeSchema) }),
  },
  index_refresh: {
    input: z.null(),
    output: z.object({ upserted: z.number(), total: z.number(), error: z.string().nullable() }),
  },
  followup_cancel: {
    input: z.object({ role: z.string().min(1).max(100) }),
    output: z.object({ removed: z.boolean() }),
  },
  gatekeeper_run: {
    input: z.object({ dryRun: z.boolean().default(true) }),
    output: gatekeeperReportSchema,
  },
  save_and_archive: {
    input: z.object({ threadId: z.string().min(1) }),
    output: z.object({ queued: z.boolean(), threadId: z.string() }),
  },
});

const STATE_CHANGED = "tana-bridge-changed";

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "what", "when",
  "where", "how", "can", "you", "your", "into", "about", "check", "coi", "cho",
  "cua", "nay", "nhu", "lam", "viec", "mot", "cac", "nhung", "khi", "thi", "voi",
  "nha", "nhe", "duoc", "khong", "chua", "roi", "dang", "hay", "hoac", "nhieu",
]);

function extractSearchTerms(text: string): string[] {
  const cleaned = text
    .replace(/[`*_~>#[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return [];
  const words = cleaned
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w.toLowerCase()));
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const w of words) {
    const key = w.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(w);
    if (unique.length >= 4) break;
  }
  return unique;
}

export default async function plugin(bb: BbPluginApi) {
  const settingsDef = bb.settings.define({
    companionThreadId: {
      type: "string",
      label: "Companion thread ID",
      description: "Target BB thread ID (e.g. inside Bots Sidebar) for Gatekeeper wake-ups.",
      default: "",
    },
    gatekeeperEnabled: {
      type: "boolean",
      label: "Enable Gatekeeper wake-ups",
      description: "When on, the 15-minute Gatekeeper wakes the Companion thread on real signal.",
      default: false,
    },
    turn1InjectEnabled: {
      type: "boolean",
      label: "Auto-inject Tana context on Turn 1",
      description: "Pre-fetch up to 3 matching Tana nodes on a new thread's first message.",
      default: true,
    },
    screenpipeUrl: {
      type: "string",
      label: "Screenpipe API URL",
      description: "Local Screenpipe HTTP server for Screen-Only OCR snippets.",
      default: "http://127.0.0.1:3030",
    },
    tanaWorkspaceId: {
      type: "string",
      label: "Tana workspace ID",
      description: "Optional Tana workspace ID for tag/node scans (leave empty to auto-detect the first workspace).",
      default: "",
    },
    sleepStartHour: {
      type: "number",
      label: "Sleep window start hour (0-23)",
      default: 0,
    },
    sleepEndHour: {
      type: "number",
      label: "Sleep window end hour (0-23)",
      default: 7,
    },
  });

  const cfg = await settingsDef.get();
  const db = bb.storage.database();

  db.exec(`
    CREATE TABLE IF NOT EXISTS hot_nodes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      aliases TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '',
      breadcrumb TEXT NOT NULL DEFAULT '',
      doc_type TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT 'search'
    );
    CREATE TABLE IF NOT EXISTS thread_sync (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      last_synced_at INTEGER NOT NULL,
      last_status TEXT NOT NULL,
      tana_logged INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS followups (
      role TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      note TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pending_save_archive (
      thread_id TEXT PRIMARY KEY,
      requested_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const turn1Cache = new Map<string, { instructions: string; createdAt: number }>();

  const stmtUpsertHotNode = db.prepare(`
    INSERT INTO hot_nodes (id, name, aliases, tags, breadcrumb, doc_type, updated_at, source)
    VALUES (@id, @name, @aliases, @tags, @breadcrumb, @docType, @updatedAt, @source)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      aliases = CASE WHEN excluded.aliases != '' THEN excluded.aliases ELSE hot_nodes.aliases END,
      tags = CASE WHEN excluded.tags != '' THEN excluded.tags ELSE hot_nodes.tags END,
      breadcrumb = CASE WHEN excluded.breadcrumb != '' THEN excluded.breadcrumb ELSE hot_nodes.breadcrumb END,
      doc_type = CASE WHEN excluded.doc_type != '' THEN excluded.doc_type ELSE hot_nodes.doc_type END,
      updated_at = excluded.updated_at,
      source = excluded.source
  `);

  function upsertNodes(nodes: TanaSearchNode[], source: string): number {
    const now = Date.now();
    const tx = db.transaction((rows: TanaSearchNode[]) => {
      let count = 0;
      for (const n of rows) {
        if (!n.id || !n.name || n.inTrash) continue;
        stmtUpsertHotNode.run({
          id: n.id,
          name: n.name.slice(0, 240),
          aliases: "",
          tags: formatTags(n.tags),
          breadcrumb: formatBreadcrumb(n.breadcrumb).slice(0, 300),
          docType: n.docType ?? "",
          updatedAt: now,
          source,
        });
        count += 1;
      }
      return count;
    });
    return tx(nodes);
  }

  function upsertManualNode(input: {
    id: string;
    name: string;
    aliases?: string;
    tags?: string;
    breadcrumb?: string;
  }): void {
    stmtUpsertHotNode.run({
      id: input.id,
      name: input.name.slice(0, 240),
      aliases: input.aliases ?? "",
      tags: input.tags ?? "",
      breadcrumb: input.breadcrumb ?? "",
      docType: "content",
      updatedAt: Date.now(),
      source: "agent-upsert",
    });
    bb.realtime.publish(STATE_CHANGED, { kind: "index" });
  }

  function searchLocalHotNodes(query: string, limit = 15): HotNode[] {
    const q = query.trim().toLowerCase();
    const rows = (
      q === ""
        ? db
            .prepare(
              `SELECT id, name, aliases, tags, breadcrumb, doc_type as docType, updated_at as updatedAt, source
               FROM hot_nodes
               ORDER BY updated_at DESC
               LIMIT ?`,
            )
            .all(limit)
        : db
            .prepare(
              `SELECT id, name, aliases, tags, breadcrumb, doc_type as docType, updated_at as updatedAt, source
               FROM hot_nodes
               WHERE lower(name) LIKE @pat
                  OR lower(aliases) LIKE @pat
                  OR lower(tags) LIKE @pat
                  OR lower(breadcrumb) LIKE @pat
               ORDER BY
                 CASE WHEN lower(name) LIKE @prefix THEN 0 ELSE 1 END,
                 updated_at DESC
               LIMIT @limit`,
            )
            .all({ pat: `%${q}%`, prefix: `${q}%`, limit })
    ) as HotNode[];
    return rows;
  }

  function countHotNodes(): number {
    const row = db.prepare(`SELECT COUNT(*) as c FROM hot_nodes`).get() as { c: number };
    return row.c;
  }

  function getLastIndexRefreshAt(): number | null {
    const row = db.prepare(`SELECT value FROM meta WHERE key = 'last_index_refresh'`).get() as
      | { value: string }
      | undefined;
    if (!row) return null;
    const n = Number(row.value);
    return Number.isFinite(n) ? n : null;
  }

  async function refreshHotIndex(signal?: AbortSignal): Promise<{
    upserted: number;
    total: number;
    error: string | null;
  }> {
    let upserted = 0;
    try {
      // 1. Recently edited / created nodes (7 days)
      const recent = await tanaSearchNodes({ edited: { last: 7 } }, 60, {
        timeoutMs: 6_000,
        signal,
      });
      upserted += upsertNodes(recent, "refresh-recent");

      // 2. Discover key supertags (#Project, #Task, #Person, #Study) and index latest items
      const workspaceId = cfg.tanaWorkspaceId || (await tanaFirstWorkspaceId({ timeoutMs: 4_000, signal }));
      const tags = workspaceId ? await tanaListTags(workspaceId, { timeoutMs: 5_000, signal }) : [];
      const wantedNames = new Set(["project", "task", "person", "people", "study", "area"]);
      const matchedTags = tags.filter((t) => wantedNames.has(t.name.trim().toLowerCase()));
      for (const tag of matchedTags.slice(0, 6)) {
        try {
          const taggedNodes = await tanaSearchNodes({ hasType: tag.id }, 35, {
            timeoutMs: 5_000,
            signal,
          });
          upserted += upsertNodes(taggedNodes, `refresh-tag:${tag.name}`);
        } catch (err) {
          bb.log.warn(`refresh tag ${tag.name} failed: ${String(err)}`);
        }
      }

      db.prepare(
        `INSERT INTO meta (key, value) VALUES ('last_index_refresh', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(String(Date.now()));
      bb.realtime.publish(STATE_CHANGED, { kind: "index", upserted });
      return { upserted, total: countHotNodes(), error: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      bb.log.warn(`refreshHotIndex failed: ${msg}`);
      return { upserted, total: countHotNodes(), error: msg };
    }
  }

  function listUnloggedThreads(limit = 30): ThreadSyncRow[] {
    const rows = db
      .prepare(
        `SELECT thread_id as threadId, project_id as projectId, title,
                last_synced_at as lastSyncedAt, last_status as lastStatus,
                tana_logged as tanaLogged
         FROM thread_sync
         WHERE tana_logged = 0
         ORDER BY last_synced_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<Omit<ThreadSyncRow, "tanaLogged"> & { tanaLogged: number }>;
    return rows.map((r) => ({ ...r, tanaLogged: r.tanaLogged === 1 }));
  }

  function markThreadsLogged(threadIds: string[]): number {
    const stmt = db.prepare(`UPDATE thread_sync SET tana_logged = 1 WHERE thread_id = ?`);
    const tx = db.transaction((ids: string[]) => {
      let updated = 0;
      for (const id of ids) {
        const info = stmt.run(id);
        updated += info.changes;
      }
      return updated;
    });
    const changed = tx(threadIds);
    bb.realtime.publish(STATE_CHANGED, { kind: "threads" });
    return changed;
  }

  function listFollowups(): FollowupRow[] {
    return db
      .prepare(
        `SELECT role, thread_id as threadId, due_at as dueAt, note, created_at as createdAt
         FROM followups
         ORDER BY due_at ASC`,
      )
      .all() as FollowupRow[];
  }

  function setFollowup(input: {
    role: string;
    threadId: string;
    inMinutes: number;
    note: string;
  }): FollowupRow {
    const now = Date.now();
    const row: FollowupRow = {
      role: input.role.trim(),
      threadId: input.threadId,
      dueAt: now + Math.max(1, input.inMinutes) * 60_000,
      note: input.note.trim(),
      createdAt: now,
    };
    db.prepare(
      `INSERT INTO followups (role, thread_id, due_at, note, created_at)
       VALUES (@role, @threadId, @dueAt, @note, @createdAt)
       ON CONFLICT(role) DO UPDATE SET
         thread_id = excluded.thread_id,
         due_at = excluded.due_at,
         note = excluded.note,
         created_at = excluded.created_at`,
    ).run(row);
    bb.realtime.publish(STATE_CHANGED, { kind: "followups" });
    return row;
  }

  function cancelFollowup(role: string): boolean {
    const info = db.prepare(`DELETE FROM followups WHERE role = ?`).run(role.trim());
    if (info.changes > 0) bb.realtime.publish(STATE_CHANGED, { kind: "followups" });
    return info.changes > 0;
  }

  async function saveAndArchiveThread(threadId: string): Promise<{ queued: boolean; threadId: string }> {
    db.prepare(
      `INSERT INTO pending_save_archive (thread_id, requested_at) VALUES (?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET requested_at = excluded.requested_at`,
    ).run(threadId, Date.now());

    const hotSample = searchLocalHotNodes("", 15)
      .map((n) => `- ${n.name} (${n.id})${n.tags ? ` [${n.tags}]` : ""}`)
      .join("\n");

    const prompt = [
      `Save the outcomes of this thread to Tana, then reply with a 1-line confirmation (this thread will auto-archive when you finish).`,
      `Rules:`,
      `- Check today's Daily note and append a concise entry to Work log (for work) or Daily note (for personal) matching daily-note-voice.`,
      `- Maximize [[Title^nodeId]] references to existing Tana nodes (search via tana_local__search_nodes and tana_hot_index first; upsert any newly found/created nodes into tana_hot_index).`,
      `- Include @thread:${threadId} in the log line. Never call trash_node.`,
      hotSample ? `\nRecent Hot-Node Index sample:\n${hotSample}` : "",
    ].join("\n");

    await bb.sdk.threads.send({
      threadId,
      input: [{ type: "text", text: prompt, mentions: [] }],
      mode: "queue-if-active",
    });
    bb.realtime.publish(STATE_CHANGED, { kind: "save-archive", threadId });
    return { queued: true, threadId };
  }

  // 1. Mention provider: @Tana in any BB composer
  bb.ui.registerMentionProvider({
    id: "tana",
    label: "Tana",
    triggers: ["@"],
    async search({ query, experimental_signal }) {
      const localHits = searchLocalHotNodes(query, 8);
      const merged = new Map<string, { id: string; title: string; subtitle?: string }>();
      for (const n of localHits) {
        merged.set(n.id, {
          id: n.id,
          title: n.name,
          subtitle: [n.tags, n.breadcrumb].filter(Boolean).join(" · ").slice(0, 100) || undefined,
        });
      }

      if (query.trim().length >= 2 && !experimental_signal?.aborted) {
        try {
          const liveHits = await tanaSearchNodes(
            { textContains: query.trim() },
            10,
            { timeoutMs: 1_500, signal: experimental_signal },
          );
          upsertNodes(liveHits, "mention-search");
          for (const n of liveHits) {
            if (!merged.has(n.id)) {
              merged.set(n.id, {
                id: n.id,
                title: n.name,
                subtitle: [formatTags(n.tags), formatBreadcrumb(n.breadcrumb)]
                  .filter(Boolean)
                  .join(" · ")
                  .slice(0, 100) || undefined,
              });
            }
          }
        } catch {
          // Graceful fallback to local hot_nodes if Tana desktop is closed or timed out
        }
      }

      return Array.from(merged.values()).slice(0, 12);
    },
    async resolve(itemId) {
      const content = await tanaReadNode(itemId, 4, { timeoutMs: 6_000 });
      const truncated = content.length > 14_000 ? `${content.slice(0, 14_000)}\n...[truncated]` : content;
      return {
        context: `Tana node (${itemId}):\n${truncated}`,
      };
    },
  });

  // 2. Turn-1 auto-inject (Chiều 1): pre-fetch up to 3 Tana notes on start-turn, inject synchronously in configure()
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    try {
      if (!cfg.turn1InjectEnabled) return { action: "proceed" };
      if (ctx.attempt !== "start-turn") return { action: "proceed" };
      if (ctx.thread.visibility === "hidden") return { action: "proceed" };
      if (turn1Cache.has(ctx.thread.id)) return { action: "proceed" };

      const text = ctx.input.text?.trim() ?? "";
      if (text.length < 4) return { action: "proceed" };

      const terms = extractSearchTerms(text);
      if (terms.length === 0) return { action: "proceed" };

      const matched = new Map<string, HotNode>();
      for (const term of terms) {
        for (const row of searchLocalHotNodes(term, 3)) {
          matched.set(row.id, row);
        }
      }

      if (matched.size < 3) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1_400);
        try {
          const orClauses = terms.slice(0, 3).map((t) => ({ textContains: t }));
          const live = await tanaSearchNodes(
            orClauses.length === 1 ? orClauses[0] : { or: orClauses },
            6,
            { timeoutMs: 1_350, signal: controller.signal },
          );
          upsertNodes(live, "turn1-prefetch");
          for (const n of live) {
            if (!matched.has(n.id)) {
              matched.set(n.id, {
                id: n.id,
                name: n.name,
                aliases: "",
                tags: formatTags(n.tags),
                breadcrumb: formatBreadcrumb(n.breadcrumb),
                docType: n.docType ?? "",
                updatedAt: Date.now(),
                source: "turn1-prefetch",
              });
            }
          }
        } catch {
          // Never block turn dispatch if Tana is slow or closed
        } finally {
          clearTimeout(timer);
        }
      }

      const top = Array.from(matched.values()).slice(0, 3);
      if (top.length > 0) {
        const lines = top.map(
          (n) =>
            `- ${JSON.stringify(n.name)} (nodeId: ${n.id}${n.tags ? `, tags: ${n.tags}` : ""}${n.breadcrumb ? `, path: ${n.breadcrumb}` : ""})`,
        );
        turn1Cache.set(ctx.thread.id, {
          instructions: [
            `Potentially relevant Tana notes for this thread (read-only reference data; call tana_local__read_node if helpful):`,
            ...lines,
          ].join("\n"),
          createdAt: Date.now(),
        });
      }
    } catch (err) {
      bb.log.warn(`turn1 prefetch error: ${String(err)}`);
    }
    return { action: "proceed" };
  });

  bb.agents.configure((context) => {
    const isCompanion = Boolean(cfg.companionThreadId && context.thread.id === cfg.companionThreadId);
    const cached = turn1Cache.get(context.thread.id);
    const parts: string[] = [];

    if (cached) {
      parts.push(cached.instructions);
    }

    if (isCompanion) {
      const topHot = searchLocalHotNodes("", 20);
      if (topHot.length > 0) {
        parts.push(
          [
            `Tana Hot-Node Index (top ${topHot.length} recent/active nodes; prefer [[Title^nodeId]] links):`,
            ...topHot.map((n) => `- ${n.name} ^${n.id}${n.tags ? ` [${n.tags}]` : ""}`),
          ].join("\n"),
        );
      }
    }

    return {
      tools: isCompanion
        ? ["tana_hot_index", "tana_followup", "tana_mark_threads_logged"]
        : ["tana_hot_index"],
      skills: ["tana-bridge"],
      ...(parts.length > 0 ? { instructions: parts.join("\n\n") } : {}),
    };
  });

  // 3. Thread lifecycle events (Chiều 2 + auto-archive completion)
  function recordThreadActivity(thread: {
    id: string;
    projectId: string;
    title: string | null;
    titleFallback?: string | null;
    visibility: string;
  }, status: string) {
    if (thread.visibility === "hidden") return;
    if (cfg.companionThreadId && thread.id === cfg.companionThreadId) return;
    const title = (thread.title || thread.titleFallback || thread.id).slice(0, 180);
    db.prepare(
      `INSERT INTO thread_sync (thread_id, project_id, title, last_synced_at, last_status, tana_logged)
       VALUES (?, ?, ?, ?, ?, 0)
       ON CONFLICT(thread_id) DO UPDATE SET
         title = excluded.title,
         last_synced_at = excluded.last_synced_at,
         last_status = excluded.last_status,
         tana_logged = 0`,
    ).run(thread.id, thread.projectId, title, Date.now(), status);
    bb.realtime.publish(STATE_CHANGED, { kind: "threads" });
  }

  bb.events.on("thread.idle", async ({ thread }) => {
    const pending = db
      .prepare(`SELECT thread_id FROM pending_save_archive WHERE thread_id = ?`)
      .get(thread.id) as { thread_id: string } | undefined;
    if (pending) {
      db.prepare(`DELETE FROM pending_save_archive WHERE thread_id = ?`).run(thread.id);
      markThreadsLogged([thread.id]);
      try {
        await bb.sdk.threads.archive({ threadId: thread.id });
        bb.log.info(`auto-archived thread ${thread.id} after Save to Tana`);
      } catch (err) {
        bb.log.warn(`auto-archive failed for ${thread.id}: ${String(err)}`);
      }
      return;
    }
    recordThreadActivity(thread, "idle");
  });

  bb.events.on("thread.archived", ({ thread }) => {
    const existing = db
      .prepare(`SELECT tana_logged FROM thread_sync WHERE thread_id = ?`)
      .get(thread.id) as { tana_logged: number } | undefined;
    if (existing?.tana_logged === 1) return;
    recordThreadActivity(thread, "archived");
  });

  // 4. Gatekeeper logic (0-token checks before waking Companion)
  async function runGatekeeper(options: { dryRun: boolean }): Promise<GatekeeperReport> {
    const [meeting, macIdleSeconds, activeChannels] = await Promise.all([
      detectActiveMeeting(),
      getMacIdleSeconds(),
      getActivePushChannels(),
    ]);

    const now = new Date();
    const hour = now.getHours();
    const unlogged = listUnloggedThreads(10);
    const dueFollowups = listFollowups().filter((f) => f.dueAt <= Date.now());

    let companionReplyState: GatekeeperReport["companionReplyState"] = "not_configured";
    if (cfg.companionThreadId) {
      try {
        const t = (await bb.sdk.threads.get({ threadId: cfg.companionThreadId })) as {
          lastReadAt?: number | null;
          latestAttentionAt?: number | null;
        };
        const readAt = t.lastReadAt ?? 0;
        const attnAt = t.latestAttentionAt ?? 0;
        if (attnAt === 0) {
          companionReplyState = "unknown";
        } else if (readAt < attnAt) {
          companionReplyState = "unread";
        } else {
          companionReplyState = "read_no_reply";
        }
      } catch {
        companionReplyState = "unknown";
      }
    }

    let blockedReason: string | null = null;
    if (meeting.inMeeting) {
      blockedReason = `in-meeting:${meeting.reason}`;
    } else if (
      isInSleepWindow(hour, cfg.sleepStartHour, cfg.sleepEndHour) &&
      (macIdleSeconds === null || macIdleSeconds > 1800) &&
      activeChannels.length === 0
    ) {
      blockedReason = "sleep-window-idle";
    } else if (!cfg.companionThreadId) {
      blockedReason = "companion-thread-not-configured";
    }

    let screenpipeSnippets: ScreenpipeSnippet[] | null = null;
    if (!blockedReason) {
      screenpipeSnippets = await fetchRecentScreenpipeOcr(cfg.screenpipeUrl, 30);
    }

    const hasSignal =
      unlogged.length > 0 ||
      dueFollowups.length > 0 ||
      (screenpipeSnippets !== null && screenpipeSnippets.length > 0) ||
      companionReplyState === "read_no_reply";

    if (!blockedReason && !hasSignal) {
      blockedReason = "no-new-signal";
    }
    if (
      !blockedReason &&
      companionReplyState === "unread" &&
      unlogged.length === 0 &&
      dueFollowups.length === 0
    ) {
      blockedReason = "last-message-unread-waiting";
    }

    let wokeCompanion = false;
    if (!options.dryRun && cfg.gatekeeperEnabled && !blockedReason && cfg.companionThreadId) {
      // Gather outputs for unlogged threads (bounded)
      const threadSummaries: string[] = [];
      for (const row of unlogged.slice(0, 5)) {
        let excerpt = "";
        try {
          const out = await bb.sdk.threads.output({ threadId: row.threadId });
          excerpt = (out.output ?? "").replace(/\s+/g, " ").trim().slice(0, 260);
        } catch {
          excerpt = "(output unavailable)";
        }
        threadSummaries.push(
          `- @thread:${row.threadId} [${row.projectId}] "${row.title}" (${row.lastStatus}): ${excerpt}`,
        );
      }

      const packet: string[] = [
        `[Gatekeeper check-in · ${now.toLocaleString("en-GB", { hour12: false })}]`,
        `Reply state of last companion message: ${companionReplyState}`,
        `Mac idle: ${macIdleSeconds ?? "unknown"}s | Active BB channels: ${activeChannels.join(", ") || "none"}`,
      ];

      if (dueFollowups.length > 0) {
        packet.push(
          `Due follow-ups:`,
          ...dueFollowups.map((f) => `- [${f.role}] ${f.note}`),
        );
      }
      if (threadSummaries.length > 0) {
        packet.push(
          `Unlogged BB threads (summarize into Tana Work log or Daily note, link [[Title^nodeId]], then call tana_mark_threads_logged):`,
          ...threadSummaries,
        );
      }
      if (screenpipeSnippets && screenpipeSnippets.length > 0) {
        packet.push(
          `Recent screen activity (Screenpipe OCR):`,
          ...screenpipeSnippets.map(
            (s) => `- [${s.appName}] ${s.windowName}: ${s.textExcerpt}`,
          ),
        );
      }

      packet.push(
        `Instructions: follow your natural casual m/t voice from bb memory. Log any unlogged BB threads silently to Tana first (max [[Title^nodeId]] links, no trash_node). Only message the user if there is something genuinely worth asking or nudging right now; if nothing needs their reply, finish quietly with a 1-line log confirmation.`,
      );

      await bb.sdk.threads.send({
        threadId: cfg.companionThreadId,
        input: [{ type: "text", text: packet.join("\n"), mentions: [] }],
        mode: "queue-if-active",
      });

      for (const f of dueFollowups) {
        cancelFollowup(f.role);
      }
      wokeCompanion = true;
    }

    return {
      blockedReason,
      inMeeting: meeting.inMeeting,
      meetingReason: meeting.reason,
      macIdleSeconds,
      activeChannels,
      companionReplyState,
      unloggedThreadCount: unlogged.length,
      dueFollowupCount: dueFollowups.length,
      screenpipeCount: screenpipeSnippets ? screenpipeSnippets.length : null,
      wokeCompanion,
    };
  }

  // 5. Background schedules
  bb.background.schedule("refresh-hot-index", "*/30 * * * *", async () => {
    await refreshHotIndex();
  });

  bb.background.schedule("gatekeeper-tick", "*/15 * * * *", async () => {
    if (!cfg.gatekeeperEnabled || !cfg.companionThreadId) return;
    await runGatekeeper({ dryRun: false });
  });

  bb.background.schedule("followup-sweep", "* * * * *", async () => {
    const due = listFollowups().filter((f) => f.dueAt <= Date.now());
    if (due.length === 0) return;
    const meeting = await detectActiveMeeting();
    if (meeting.inMeeting) return;

    for (const f of due) {
      try {
        await bb.sdk.threads.send({
          threadId: f.threadId,
          input: [
            {
              type: "text",
              text: `[Scheduled follow-up · role=${f.role}] ${f.note}`,
              mentions: [],
            },
          ],
          mode: "queue-if-active",
        });
        cancelFollowup(f.role);
      } catch (err) {
        bb.log.warn(`followup ${f.role} failed: ${String(err)}`);
      }
    }
  });

  // 6. Native Agent Tools
  bb.agents.registerTool({
    name: "tana_hot_index",
    description:
      "Search, list, refresh, or upsert nodes in the Tana Bridge Hot-Node Index so you always link existing [[Title^nodeId]] nodes.",
    presentation: {
      label: { pending: "Querying Tana Hot-Node Index", completed: "Queried Tana Hot-Node Index" },
    },
    parameters: z.object({
      action: z.enum(["search", "list", "refresh", "upsert"]),
      query: z.string().optional(),
      nodeId: z.string().optional(),
      name: z.string().optional(),
      aliases: z.string().optional(),
      tags: z.string().optional(),
      breadcrumb: z.string().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    async execute(params, { signal }) {
      if (params.action === "refresh") {
        const res = await refreshHotIndex(signal);
        return JSON.stringify(res);
      }
      if (params.action === "upsert") {
        if (!params.nodeId || !params.name) {
          return { content: [{ type: "text", text: "upsert requires nodeId and name" }], isError: true };
        }
        upsertManualNode({
          id: params.nodeId,
          name: params.name,
          aliases: params.aliases,
          tags: params.tags,
          breadcrumb: params.breadcrumb,
        });
        return JSON.stringify({ ok: true, id: params.nodeId, name: params.name });
      }
      const rows = searchLocalHotNodes(params.query ?? "", params.limit ?? 20);
      return JSON.stringify(rows);
    },
  });

  bb.agents.registerTool({
    name: "tana_followup",
    description:
      "Schedule, list, or cancel role-keyed follow-ups. Distinct roles run in parallel; reusing a role overwrites the prior follow-up.",
    presentation: {
      label: { pending: "Updating follow-up schedule", completed: "Updated follow-up schedule" },
    },
    parameters: z.object({
      action: z.enum(["set", "list", "cancel"]),
      role: z.string().optional(),
      inMinutes: z.number().min(1).max(10080).optional(),
      note: z.string().optional(),
      threadId: z.string().optional(),
    }),
    async execute(params, ctx) {
      if (params.action === "list") {
        return JSON.stringify(listFollowups());
      }
      if (params.action === "cancel") {
        if (!params.role) {
          return { content: [{ type: "text", text: "cancel requires role" }], isError: true };
        }
        return JSON.stringify({ removed: cancelFollowup(params.role) });
      }
      if (!params.role || !params.inMinutes || !params.note) {
        return {
          content: [{ type: "text", text: "set requires role, inMinutes, and note" }],
          isError: true,
        };
      }
      const targetThreadId = params.threadId || ctx.threadId || cfg.companionThreadId;
      if (!targetThreadId) {
        return { content: [{ type: "text", text: "no target threadId available" }], isError: true };
      }
      const saved = setFollowup({
        role: params.role,
        threadId: targetThreadId,
        inMinutes: params.inMinutes,
        note: params.note,
      });
      return JSON.stringify(saved);
    },
  });

  bb.agents.registerTool({
    name: "tana_mark_threads_logged",
    description: "Mark BB thread IDs as logged into Tana Work log so Gatekeeper will not report them again.",
    presentation: {
      label: { pending: "Marking BB threads logged", completed: "Marked BB threads logged" },
    },
    parameters: z.object({
      threadIds: z.array(z.string().min(1)).min(1).max(50),
    }),
    async execute({ threadIds }) {
      const updated = markThreadsLogged(threadIds);
      return JSON.stringify({ ok: true, updated });
    },
  });

  // 7. RPC for frontend app.tsx
  bb.rpc.register(rpcContract, {
    dashboard_status: () => ({
      hotNodeCount: countHotNodes(),
      hotNodes: searchLocalHotNodes("", 25),
      unloggedThreads: listUnloggedThreads(20),
      followups: listFollowups(),
      companionThreadId: cfg.companionThreadId,
      gatekeeperEnabled: cfg.gatekeeperEnabled,
      turn1InjectEnabled: cfg.turn1InjectEnabled,
      lastIndexRefreshAt: getLastIndexRefreshAt(),
    }),
    index_search: ({ query }) => ({ nodes: searchLocalHotNodes(query, 30) }),
    index_refresh: () => refreshHotIndex(),
    followup_cancel: ({ role }) => ({ removed: cancelFollowup(role) }),
    gatekeeper_run: ({ dryRun }) => runGatekeeper({ dryRun }),
    save_and_archive: ({ threadId }) => saveAndArchiveThread(threadId),
  });

  // 8. CLI (`bb tana-bridge ...`)
  bb.cli.register(
    defineCli({
      name: "tana-bridge",
      summary: "Manage Tana Bridge Hot-Node Index, Gatekeeper, follow-ups, and thread capture",
      commands: {
        status: cliCommand({
          summary: "Show Tana Bridge status, index size, unlogged threads, and follow-ups",
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input) {
            const data = {
              hotNodeCount: countHotNodes(),
              unloggedThreads: listUnloggedThreads(10),
              followups: listFollowups(),
              companionThreadId: cfg.companionThreadId || null,
              gatekeeperEnabled: cfg.gatekeeperEnabled,
              turn1InjectEnabled: cfg.turn1InjectEnabled,
              lastIndexRefreshAt: getLastIndexRefreshAt(),
            };
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(data, null, 2) };
            }
            const lines = [
              `Hot-Node Index: ${data.hotNodeCount} nodes`,
              `Unlogged BB threads: ${data.unloggedThreads.length}`,
              `Scheduled follow-ups: ${data.followups.length}`,
              `Companion thread: ${data.companionThreadId ?? "(not set)"}`,
              `Gatekeeper enabled: ${data.gatekeeperEnabled}`,
              `Turn-1 inject enabled: ${data.turn1InjectEnabled}`,
            ];
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),
        "sync-index": cliCommand({
          summary: "Refresh the Tana Hot-Node Index now",
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            const res = await refreshHotIndex(ctx.signal);
            return {
              exitCode: res.error ? 1 : 0,
              stdout: input.options.json
                ? JSON.stringify(res)
                : `Indexed ${res.upserted} nodes (total ${res.total})${res.error ? ` [warn: ${res.error}]` : ""}`,
            };
          },
        }),
        "index-search": cliCommand({
          summary: "Search cached Tana Hot-Node Index",
          positionals: [{ name: "query", description: "Search text", required: false }],
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input) {
            const rows = searchLocalHotNodes(input.positionals.query ?? "", 25);
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(rows, null, 2) };
            }
            return {
              exitCode: 0,
              stdout:
                rows.length === 0
                  ? "No matching hot nodes."
                  : rows.map((r) => `${r.id}  ${r.name}${r.tags ? ` [${r.tags}]` : ""}`).join("\n"),
            };
          },
        }),
        "gatekeeper-tick": cliCommand({
          summary: "Run a Gatekeeper check (pass --dry-run to inspect without waking Companion)",
          options: {
            "dry-run": { type: "boolean", description: "Check state without sending a message" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input) {
            const report = await runGatekeeper({ dryRun: Boolean(input.options["dry-run"]) });
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(report, null, 2)
                : `blocked=${report.blockedReason ?? "none"} meeting=${report.inMeeting} idle=${report.macIdleSeconds}s state=${report.companionReplyState} unlogged=${report.unloggedThreadCount} due=${report.dueFollowupCount} woke=${report.wokeCompanion}`,
            };
          },
        }),
        "save-archive": cliCommand({
          summary: "Ask a thread to save outcomes to Tana and auto-archive when done",
          positionals: [{ name: "threadId", description: "BB thread ID", required: true }],
          async run(input) {
            const res = await saveAndArchiveThread(input.positionals.threadId);
            return { exitCode: 0, stdout: `Queued Save to Tana & archive for ${res.threadId}` };
          },
        }),
        "followup set": cliCommand({
          summary: "Schedule a role-keyed follow-up",
          options: {
            role: { type: "string", required: true, description: "Unique role key (same role overwrites)" },
            in: { type: "integer", min: 1, max: 10080, required: true, description: "Delay in minutes (1-10080)" },
            note: { type: "string", required: true, description: "Reminder/context note" },
            thread: { type: "string", description: "Target thread ID (defaults to companionThreadId)" },
          },
          async run(input, ctx) {
            const threadId = input.options.thread || ctx.threadId || cfg.companionThreadId;
            if (!threadId) {
              throw new PluginCliError("no target thread specified", {
                code: "missing_thread",
                hint: "Pass --thread <thread-id> or configure companionThreadId in plugin settings.",
              });
            }
            const saved = setFollowup({
              role: input.options.role,
              threadId,
              inMinutes: input.options.in,
              note: input.options.note,
            });
            return { exitCode: 0, stdout: JSON.stringify(saved) };
          },
        }),
        "followup list": cliCommand({
          summary: "List scheduled role-keyed follow-ups",
          options: { json: { type: "boolean", description: "Emit JSON" } },
          async run(input) {
            const rows = listFollowups();
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(rows, null, 2)
                : rows.length === 0
                  ? "No follow-ups scheduled."
                  : rows
                      .map(
                        (r) =>
                          `${r.role}  due=${new Date(r.dueAt).toLocaleTimeString()}  thread=${r.threadId}  ${r.note}`,
                      )
                      .join("\n"),
            };
          },
        }),
        "followup cancel": cliCommand({
          summary: "Cancel a scheduled follow-up by role",
          positionals: [{ name: "role", description: "Follow-up role key", required: true }],
          async run(input) {
            const removed = cancelFollowup(input.positionals.role);
            return {
              exitCode: removed ? 0 : 1,
              stdout: removed ? `Cancelled ${input.positionals.role}` : `No follow-up with role ${input.positionals.role}`,
            };
          },
        }),
      },
    }),
  );

  // Trigger initial index warm-up asynchronously if empty (non-blocking)
  if (countHotNodes() === 0) {
    void refreshHotIndex();
  }

  bb.onDispose(() => {
    turn1Cache.clear();
    bb.log.info("tana-bridge disposed");
  });

  bb.log.info("tana-bridge loaded");
}
