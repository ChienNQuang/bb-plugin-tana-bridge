import { useCallback, useEffect, useState } from "react";
import {
  definePluginApp,
  experimental_THREAD_ACTION_GROUPS,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type {
  FollowupRow,
  GatekeeperReport,
  HotNode,
  ThreadSyncRow,
  rpcContract,
} from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";

function TanaBridgePage() {
  const rpc = useRpc<typeof rpcContract>();
  const [hotNodeCount, setHotNodeCount] = useState(0);
  const [hotNodes, setHotNodes] = useState<HotNode[]>([]);
  const [unloggedThreads, setUnloggedThreads] = useState<ThreadSyncRow[]>([]);
  const [followups, setFollowups] = useState<FollowupRow[]>([]);
  const [companionThreadId, setCompanionThreadId] = useState("");
  const [gatekeeperEnabled, setGatekeeperEnabled] = useState(false);
  const [lastRefresh, setLastRefresh] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [gkReport, setGkReport] = useState<GatekeeperReport | null>(null);

  const loadStatus = useCallback(() => {
    rpc
      .call("dashboard_status")
      .then((res) => {
        setHotNodeCount(res.hotNodeCount);
        setHotNodes(res.hotNodes);
        setUnloggedThreads(res.unloggedThreads);
        setFollowups(res.followups);
        setCompanionThreadId(res.companionThreadId);
        setGatekeeperEnabled(res.gatekeeperEnabled);
        setLastRefresh(res.lastIndexRefreshAt);
      })
      .catch((err) => {
        toast.error(err instanceof Error ? err.message : String(err));
      });
  }, [rpc]);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  useRealtime("tana-bridge-changed", loadStatus);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      loadStatus();
      return;
    }
    const timer = setTimeout(() => {
      rpc
        .call("index_search", { query: trimmed })
        .then((res) => setHotNodes(res.nodes))
        .catch(() => {});
    }, 150);
    return () => clearTimeout(timer);
  }, [query, rpc, loadStatus]);

  const handleRefreshIndex = async () => {
    setRefreshing(true);
    try {
      const res = await rpc.call("index_refresh");
      if (res.error) {
        toast.error(`Index refresh warning: ${res.error}`);
      } else {
        toast.success(`Indexed ${res.upserted} Tana nodes (${res.total} total)`);
      }
      loadStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };

  const handleDryRunGatekeeper = async () => {
    try {
      const report = await rpc.call("gatekeeper_run", { dryRun: true });
      setGkReport(report);
      toast.info(
        report.blockedReason
          ? `Gatekeeper dry-run: blocked (${report.blockedReason})`
          : "Gatekeeper dry-run: ready to wake Companion",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl space-y-6 px-4 pb-8 pt-4 md:px-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-base font-semibold text-foreground">Tana Bridge</h1>
            <p className="text-xs text-muted-foreground">
              {hotNodeCount} hot nodes · Gatekeeper {gatekeeperEnabled ? "on" : "off"} · Companion{" "}
              <code>{companionThreadId || "not configured"}</code>
              {lastRefresh ? ` · synced ${new Date(lastRefresh).toLocaleTimeString()}` : ""}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={handleDryRunGatekeeper}>
              Gatekeeper Dry-Run
            </Button>
            <Button size="sm" onClick={handleRefreshIndex} disabled={refreshing}>
              <Icon name="RefreshCw" className="size-3.5" />
              {refreshing ? "Syncing..." : "Sync Tana Index"}
            </Button>
          </div>
        </div>

        {gkReport ? (
          <div className="rounded-lg border border-border bg-card p-3 text-xs text-foreground">
            <div className="font-medium">Last Gatekeeper Dry-Run</div>
            <div className="mt-1 text-muted-foreground">
              Blocked: <code>{gkReport.blockedReason ?? "none"}</code> · Meeting:{" "}
              <code>{gkReport.inMeeting ? gkReport.meetingReason : "no"}</code> · Idle:{" "}
              <code>{gkReport.macIdleSeconds ?? "?"}s</code> · Reply state:{" "}
              <code>{gkReport.companionReplyState}</code> · Unlogged threads:{" "}
              <code>{gkReport.unloggedThreadCount}</code> · Screenpipe snippets:{" "}
              <code>{gkReport.screenpipeCount ?? "offline"}</code>
            </div>
          </div>
        ) : null}

        <section className="space-y-2">
          <h2 className="text-sm font-medium text-foreground">
            Pending BB threads for Tana Work log ({unloggedThreads.length})
          </h2>
          {unloggedThreads.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border px-4 py-4 text-xs text-muted-foreground">
              All recent BB threads are synced.
            </div>
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border bg-card px-3">
              {unloggedThreads.map((t) => (
                <li key={t.threadId} className="flex items-center justify-between gap-2 py-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">{t.title}</div>
                    <div className="text-muted-foreground">
                      <code>{t.threadId}</code> · {t.projectId} · {t.lastStatus}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="space-y-2">
          <h2 className="text-sm font-medium text-foreground">
            Role-keyed follow-ups ({followups.length})
          </h2>
          {followups.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border px-4 py-4 text-xs text-muted-foreground">
              No active follow-ups scheduled.
            </div>
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border bg-card px-3">
              {followups.map((f) => (
                <li key={f.role} className="flex items-center justify-between gap-2 py-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-foreground">
                      <code>{f.role}</code> · due {new Date(f.dueAt).toLocaleTimeString()}
                    </div>
                    <div className="truncate text-muted-foreground">{f.note}</div>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      rpc
                        .call("followup_cancel", { role: f.role })
                        .then(() => {
                          toast.success(`Cancelled ${f.role}`);
                          loadStatus();
                        })
                        .catch((err) =>
                          toast.error(err instanceof Error ? err.message : String(err)),
                        );
                    }}
                  >
                    Cancel
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-medium text-foreground">
              Tana Hot-Node Index ({hotNodeCount})
            </h2>
            <Input
              className="h-8 max-w-xs text-xs"
              placeholder="Filter hot nodes..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {hotNodes.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border px-4 py-4 text-xs text-muted-foreground">
              No hot nodes cached yet. Click "Sync Tana Index" while Tana Outliner is open.
            </div>
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border bg-card px-3">
              {hotNodes.map((n) => (
                <li key={n.id} className="py-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-foreground">{n.name}</span>
                    <code className="shrink-0 text-muted-foreground">{n.id}</code>
                  </div>
                  {n.tags || n.breadcrumb ? (
                    <div className="truncate text-muted-foreground">
                      {[n.tags, n.breadcrumb].filter(Boolean).join(" · ")}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function useSaveToTanaRunner() {
  const rpc = useRpc<typeof rpcContract>();
  return useCallback(
    (threadId: string) => {
      rpc
        .call("save_and_archive", { threadId })
        .then(() => {
          toast.success("Saving to Tana — thread will archive once finished.");
        })
        .catch((err) => {
          toast.error(err instanceof Error ? err.message : String(err));
        });
    },
    [rpc],
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "tana-bridge",
    title: "Tana Bridge",
    icon: "BookOpen",
    path: "tana-bridge",
    component: TanaBridgePage,
  });

  app.slots.experimental_threadAction({
    id: "save-to-tana-archive",
    title: "Save to Tana & archive",
    icon: "BookOpen",
    group: experimental_THREAD_ACTION_GROUPS.lifecycle,
    placement: "header",
    useData: () => useSaveToTanaRunner(),
    item: ({ thread, data: runSave }) =>
      thread.archivedAt
        ? null
        : {
            label: "Save to Tana & archive",
            detail: "Summarize this thread into Tana Work log/Daily note, then archive",
            icon: "BookOpen",
            run: () => runSave(thread.id),
          },
  });
});
