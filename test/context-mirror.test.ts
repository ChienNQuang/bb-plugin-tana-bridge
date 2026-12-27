import { it } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_sandboxTempDir } from "@get-bb/plugin-sdk/testing/vitest-global-setup";
import plugin from "../dist/server.js";
import { crawlContext, dailyPages, parseTree, projectGraph } from "../lib/context-mirror.ts";
import { buildContextIndex } from "../lib/passive-context.ts";

const tree = [
  "- Workspace <!-- node-id: root -->",
  "  - Nimbus #Project <!-- node-id: nimbus -->",
  "    - **Project status**: [Active](tana:opt)",
  "    - [ ] Nimbus billing #Task <!-- node-id: billing -->",
  "      - **Status**: [Doing](tana:doing)",
  "    - *[... 3 children truncated due to depth limit]*",
  "  - Restricted <!-- node-id: hidden -->",
  "    - Secret child #Project <!-- node-id: leak -->",
  "  - [ref](tana:hidden) <!-- node-id: ref -->",
  "    - More #Study <!-- node-id: extra -->",
  "  - Some 12345678901 #Study <!-- node-id: pii -->",
  "  - Archive <!-- node-id: archive -->",
  "    - Old archived node #Project <!-- node-id: archived -->",
  "  - Empty heading <!-- node-id: empty -->",
].join("\n");

const blocked = new Set(["hidden"]);
const daily = "- Daily <!-- node-id: days -->\n  - [Nimbus](tana:nimbus) <!-- node-id: reference -->";

it("indexes hubs, statuses and mentions, skipping blocked branches, references, fragments and fields", () => {
  const rows = projectGraph([...parseTree(tree, blocked), ...parseTree(daily, blocked, 123456)]);
  assert.deepEqual(rows.map(row => row.id), ["nimbus", "billing", "days"]);
  assert.equal(rows[0].status, "Active");
  assert.equal(rows[0].mentionedAt, 123456);
  assert.equal(rows[1].parentId, "nimbus");
  assert.equal(rows[1].status, "Doing");
  const go = buildContextIndex([], rows);
  assert.match(go("Nimbus").instructions, /"status":"Active"/);
  assert.match(go("Nimbus").instructions, /"child":.*Nimbus billing/);
  assert.ok(go("Nimbusextended").abstained);
  assert.doesNotMatch(buildContextIndex([], rows, new Set(["billing"]))("Nimbus").instructions, /billing/);
});

it("filters broad terms and medical details outside a Health breadcrumb", () => {
  const rows = projectGraph(parseTree(tree, blocked));
  const go = buildContextIndex([
    { ...rows[0], name: "Security: Identity & Access", source: "agent-upsert" },
    { ...rows[1], name: "Khám sức khỏe", source: "agent-upsert", aliases: "khám sức khỏe" },
  ]);
  assert.ok(go("For security reasons I want separate devices").abstained);
  assert.doesNotMatch(go("khám sức khỏe").instructions, /path|tags|child|status/);
  assert.equal(go("khám sức khỏe").hits[0].id, "billing");
});

it("uses the journal year, excludes future days and ignores ordering of years", () => {
  const days = dailyPages([
    "  - 2023 <!-- node-id: old -->", "      - Mon, Dec 25 <!-- node-id: stale -->",
    "  - 2026 <!-- node-id: y -->", "      - Today, Sun, Dec 27 <!-- node-id: today -->",
    "      - Sat, Dec 26 <!-- node-id: yesterday -->", "      - Mon, Dec 28 <!-- node-id: tomorrow -->",
  ].join("\n"), new Date(2026, 11, 27, 12).getTime());
  assert.deepEqual(days.map(d => d.id), ["today", "yesterday"]);
});

it("keeps daily topic headings and priority pointers without indexing journal text", () => {
  const now = new Date(2026, 11, 27, 9).getTime();
  const day = [
    "- Today, Sun, Dec 27 <!-- node-id: day -->",
    "  - Backfill Ledger DB <!-- node-id: topic -->",
    "    - [[date:2026-12-27T08:12[Asia/Saigon]]] | example <!-- node-id: example -->",
  ].join("\n");
  const rows = projectGraph(parseTree(day, blocked, now));
  const go = buildContextIndex([], rows);
  assert.equal(go("Backfill Ledger DB", now).hits[0].id, "topic");
  assert.equal(go("My highest priority tasks", now).hits[0].id, "day");
  assert.ok(go("Create a priority queue", now).abstained);
  assert.ok(go("My highest priority tasks", now + 86400000).abstained);
});

it("scopes reads to the selected workspace, skips library and rejects incomplete snapshots", async () => {
  const calls: string[] = [];
  const call = async (tool: string, args: Record<string, unknown>) => {
    calls.push(tool);
    if (tool === "list_workspaces") return JSON.stringify([{ id: "old" }, { id: "target", homeNodeId: "home" }]);
    if (tool === "get_children") {
      assert.equal(args.nodeId, "home");
      return JSON.stringify({ children: [{ id: "root", docType: "content" }, { id: "target_STASH", docType: "content" }] });
    }
    assert.equal(args.nodeId, "root");
    assert.equal(args.rawDates, true);
    return tree;
  };
  const result = await crawlContext(call, "target", blocked);
  assert.equal(result.rows.length, 2);
  assert.deepEqual(result.blocked, ["hidden", "leak", "ref", "extra"]);
  assert.deepEqual(calls, ["list_workspaces", "get_children", "read_node"]);
  await assert.rejects(crawlContext((name, args) => name === "read_node" ? Promise.resolve("offline") : call(name, args), "target", blocked));
  await assert.rejects(crawlContext(call, "missing", blocked));
});

it("retains the last complete snapshot offline and makes no MCP calls in previews", async t => {
  const teardown = await experimental_sandboxTempDir();
  let offline = false;
  const calls = t.mock.method(childProcess, "execFile", (_cmd, args, _opts, done) => {
    const raw = args[2] === "tana_local__list_workspaces" ? '[{"id":"ws","homeNodeId":"home"}]'
      : args[2] === "tana_local__get_children" ? '{"children":[{"id":"root","docType":"content"}]}'
      : args[2] === "tana_local__read_node" ? tree : "[]";
    const result = JSON.stringify({ content: [{ type: "text", text: raw }] });
    queueMicrotask(() => done(offline ? Error("offline") : null, result, ""));
    return { stdin: { end() {} } };
  });
  syncBuiltinESMExports();
  let host = createFakePluginHost({
    pluginId: "tana-bridge", agentSkillIds: ["tana-bridge"], settings: { passiveExcludedNodeIds: "hidden" },
  });
  t.after(async () => {
    await host.harness.lifecycle.dispose();
    calls.mock.restore();
    syncBuiltinESMExports();
    await teardown();
  });
  await plugin(host.bb);
  const run = (...argv: string[]) => host.harness.behavior.runCli(argv);
  assert.equal((await run("sync-context")).exitCode, 0);
  offline = true;
  assert.equal((await run("sync-context")).exitCode, 1);
  host = await host.harness.lifecycle.reload(plugin);
  const before = calls.mock.callCount();
  assert.match((await run("preview-context", "Nimbus")).stdout, /Active/);
  assert.equal((await run("preview-context", "^leak")).stdout, "");
  assert.equal(calls.mock.callCount(), before);
});
