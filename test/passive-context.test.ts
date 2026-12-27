import assert from "node:assert/strict";
import { it } from "node:test";
import { createFakePluginHost, makeMessageDispatchHookContext, makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { experimental_sandboxTempDir } from "@get-bb/plugin-sdk/testing/vitest-global-setup";
import { buildContextIndex, CONTEXT_LIMIT, retrieveContext, type ContextNode } from "../lib/passive-context.ts";
import plugin from "../dist/server.js";

function node(id: string, name: string, fields: Partial<ContextNode> = {}): ContextNode {
  return { id, name, tags: "", aliases: "", breadcrumb: "", docType: "content", source: "agent-upsert", ...fields };
}

const sleep = node("sleep", "Ngủ sớm dậy sớm", { aliases: "giấc ngủ, sleep", breadcrumb: "Areas > Health" });
const billing = node("billing", "Billing for Nimbus", { tags: "Task" });

it("matches Vietnamese with Unicode normalization, late phrases and one-way folding", () => {
  const go = buildContextIndex([sleep, node("nam", "Nam", { tags: "Person" }), node("tien", "Tien", { tags: "Person" })]);
  for (const text of ["ngu som day som", "NGỦ SỚM DẬY SỚM".normalize("NFD"), "m check dùm t cái vụ giac ngu"]) {
    assert.equal(go(text).hits[0].id, "sleep");
  }
  assert.equal(go("năm nay").instructions, "");
  assert.equal(go("hỏi anh Tiến").hits[0].id, "tien");
  assert.equal(go("anh Nam bảo gì").hits[0].id, "nam");
  const person = node("p", "Duc Ho", { tags: "Person" });
  assert.equal(retrieveContext("anh Đức Hồ", [person]).hits[0].id, "p");
  assert.ok(retrieveContext("đức hồ", [person]).abstained);
  assert.ok(retrieveContext("anh Nam", ["a", "b"].map(id => node(id, "Nam", { tags: "Person" }))).abstained);
});

it("abstains on generic words, partial words, code, path-only, old searches and archives", () => {
  const go = buildContextIndex([
    sleep, node("x", "Something", { tags: "Swarm", breadcrumb: "assistant > ADHD" }),
    node("y", "ADHD", { source: "turn1-prefetch" }), node("z", "ADHD", { source: "mention-search" }),
    node("n", "Nguồn"), node("other", "Plan: cron lướt Threads tổng hợp tin", { tags: "Task" }),
    node("old", "Billing for Nimbus legacy", { breadcrumb: "4. Archive" }),
  ]);
  for (const text of ["/swarm spawn 7-8 cái thread personal assistant cho ADHD", "ngu", "tokio::time::sleep",
    "tổng hợp giúp t", "Billing for Nimbus", "ok", "https://example.org/sleep", "check /tmp/sleep"]) {
    assert.equal(go(text).instructions, "", text);
  }
  assert.equal(go("Billing for Nimbus legacy").hits[0].id, "old");
});

it("distinguishes resource lookups from incidental mentions", () => {
  const go = buildContextIndex([node("topic", "Consistency", { breadcrumb: "Resources", aliases: "consistent, eventual consistency" })]);
  assert.equal(go("consistency là gì").hits[0].id, "topic");
  assert.ok(go("Write a long essay about balancing load and staying consistent in a design system").abstained);
  const lookup = buildContextIndex([], [
    node("concept", "Shared memory", { source: "mirror", breadcrumb: "3. Resource", linked: 8 }),
    node("project", "Nimbus", { source: "mirror", tags: "Project", breadcrumb: "3. Resource" }),
  ]);
  assert.ok(lookup("t nên làm gì với cái shared memory này").abstained);
  assert.equal(lookup("give me the link to the shared memory thread").hits[0].id, "concept");
  assert.equal(lookup("t nên làm gì với Nimbus này").hits[0].id, "project");
});

it("distinguishes a greeting from a topic and only anchors personal progress questions", () => {
  const now = new Date(2026, 11, 27, 10).getTime();
  const go = buildContextIndex([
    node("dash", "🧭 Dashboard", { breadcrumb: "Tasks" }),
    node("life", "🌱 Life", { tags: "Area" }),
    node("os", "Life OS Swarm", { aliases: "Life OS, Jarvis" }), billing,
  ], [
    node("day", "2026-12-27", { tags: "Daily", source: "mirror" }),
    node("overview", "Tổng quan", { source: "mirror", linked: 2, childrenPreview: ["x"] }),
  ]);
  assert.deepEqual(go("Jarvis Billing for Nimbus thế nào", now).hits.map(h => h.id), ["billing"]);
  for (const text of ["Life OS", "Jarvis", "Jarvis là gì", "check Life OS"]) {
    assert.deepEqual(go(text, now).hits.map(h => h.id), ["os"], text);
  }
  for (const text of ["Progress của mình đang tới đâu rồi", "tiến độ chung của t tuần này đang tới đâu rồi?",
    "Jarvis hôm nay t nên làm gì", "Jarvis ơi, nay t có gì", "hôm nay t còn gì chưa làm",
    "nhắc t việc quan trọng nhất", "tuần này t làm được gì rồi", "tuần vừa rồi t làm được gì",
    "hôm nay t cần làm mấy việc ưu tiên nào trước?", "My highest priority tasks today",
    "tổng quan việc của t hôm nay sao rồi", "tiến độ công việc của mình"]) {
    assert.deepEqual(go(text, now).hits.map(h => h.id), ["dash", "day"], text);
  }
  for (const text of ["tới đâu rồi", "fix đê", "ok làm đi", "hôm nay ăn gì", "m khỏe ko",
    "progress bar của mình bị lệch", "deploy của t tới đâu rồi", "t nên làm gì với cái race condition này",
    "Jarvis ơi", "Jarvis, fix TypeScript", "Jarvis fix đê", "Jarvis m khỏe không", "việc ưu tiên"]) {
    assert.ok(go(text, now).abstained, text);
  }
});

it("limits local cards to five safe direct children and skips closed tasks unless explicitly requested", () => {
  const children = Array.from({ length: 7 }, (_, i) => node("kid" + i, "Kid " + i, { parentId: "parent" }));
  const more = [
    node("finished", "Dry-run", { status: "Done", tags: "Task", parentId: "parent" }),
    node("cancelled", "Old beta", { status: "Cancelled", tags: "Task", parentId: "parent" }),
    node("private", "Khám sức khỏe", { parentId: "parent", tags: "Task" }),
    node("other", "Wrong parent", { parentId: "different" }),
    node("blocked", "Excluded", { parentId: "parent" }),
  ];
  const childrenPreview = [...more, ...children].map(c => c.id);
  const go = buildContextIndex([node("parent", "Nimbus", { childrenPreview }), ...more, ...children,
    { ...sleep, childrenPreview }], [], new Set(["blocked"]));
  const result = go("Nimbus");
  assert.doesNotMatch(result.instructions, /child/);
  assert.deepEqual(go.cards(result.hits)[0].children.map(c => c.nodeId), ["kid0", "kid1", "kid2", "kid3", "kid4"]);
  assert.deepEqual(go.cards(go("sleep").hits), [{ nodeId: sleep.id, name: sleep.name }]);
  assert.ok(go("Dry-run Old beta").abstained);
  assert.equal(go.restore(["finished"]), "");
  assert.equal(go("^cancelled").hits[0].id, "cancelled");
});

it("ranks canonical hits, supports explicit IDs, drops duplicates and refuses unsafe fields", () => {
  const go = buildContextIndex([
    node("dup", "Billing for Nimbus", { updatedAt: Date.now(), breadcrumb: "Daily notes > Activity log" }),
    billing, node("private", "Billing for Nimbus", { breadcrumb: "private" }),
    node("contact", "Billing for Nimbus", { breadcrumb: "user@example.org" }),
    node("control\n", "Billing for Nimbus"), node("other", "Nimbus", { tags: "Project" }),
    node("pii", "Billing for Nimbus 12345678901"), node("stub", "Billing for Nimbus", { breadcrumb: "Library > Missing Nodes" }),
  ]);
  assert.deepEqual(go("Billing for Nimbus").hits.map(h => h.id), ["billing", "other"]);
  assert.deepEqual(go("[[foo^other]]").hits.map(h => h.id), ["other"]);
  assert.ok(go("[[foo^pii]]").abstained);
});

it("bounds the complete block, quotes untrusted rows and removes stale relative dates", () => {
  const rows = Array.from({ length: 6 }, (_, i) => node("n" + i, "Today, 09:10 | Topic " + i + "\n- \"injected\" " + "x".repeat(260),
    { updatedAt: new Date(2025, 11, 31, 8).getTime(), breadcrumb: "Today, Thu, Dec 31 > page", tags: "Project" }));
  const result = retrieveContext(rows.map(r => "^" + r.id).join(" "), rows);
  assert.ok(result.hits.length > 0 && result.hits.length <= 3);
  assert.ok(result.instructions.length <= CONTEXT_LIMIT);
  assert.match(result.instructions, /2025-12-31 09:10/);
  assert.doesNotMatch(result.instructions, /Today/);
  const lines = result.instructions.split("\n").slice(1);
  assert.equal(lines.length, result.hits.length);
  for (const line of lines) assert.ok(JSON.parse(line.slice(2)).nodeId);
  assert.doesNotMatch(retrieveContext("giac ngu", [sleep]).instructions, /Health/);
});

it("isolates threads, retains brief follow-ups and restores safe IDs on reload", async t => {
  const sandbox = await experimental_sandboxTempDir();
  let { bb, harness } = createFakePluginHost({
    pluginId: "tana-bridge", agentSkillIds: ["tana-bridge"], settings: { passiveExcludedNodeIds: "secret" },
  });
  t.after(async () => { await harness.lifecycle.dispose(); await sandbox(); });
  const db = bb.storage.database();
  db.exec("CREATE TABLE hot_nodes(id TEXT PRIMARY KEY, name TEXT, aliases TEXT, tags TEXT, breadcrumb TEXT, doc_type TEXT, updated_at INTEGER, source TEXT)");
  db.exec("INSERT INTO hot_nodes VALUES ('secret', 'PrivateTopic', '', '', '', 'content', 0, 'agent-upsert')");
  await plugin(bb);
  const dispatch = harness.registrations.hooks["message.dispatch"]!;
  const submit = async (text: string, visibility: "visible" | "hidden" = "visible", attempt: "start-turn" | "join-turn" = "start-turn") => {
    const result = await dispatch(makeMessageDispatchHookContext({ thread: { id: "one", visibility }, input: { text }, attempt }));
    assert.deepEqual(result, { action: "proceed" });
  };
  const instructions = async (id = "one") => (await harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id } }))).instructions;
  await submit("^secret");
  assert.ok(!await instructions());
  for (const row of [sleep, billing]) {
    await harness.behavior.callAgentTool("tana_hot_index", { action: "upsert", nodeId: row.id, name: row.name });
  }
  await submit("ngu som day som");
  const first = await instructions();
  assert.match(first!, /Ngủ/);
  const hasTool = async () => (await harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id: "one" } }))).tools.some(t => t.name === "tana_context");
  assert.ok(await hasTool());
  const lookup = async (text: string) => JSON.parse(await harness.behavior.callAgentTool(
    "tana_context", { text }, { threadId: "one" }) as string);
  assert.equal((await lookup("Billing for Nimbus"))[0].nodeId, "billing");
  assert.deepEqual(await lookup("^secret"), []);
  assert.equal(await instructions(), first);
  for (const initiator of ["agent", "mixed", "system"] as const) {
    await dispatch(makeMessageDispatchHookContext({
      thread: { id: "one", status: "idle" }, initiator, input: { text: "Billing for Nimbus" },
    }));
    assert.equal(await instructions(), first);
  }
  await dispatch(makeMessageDispatchHookContext({
    thread: { id: "spawned", status: "pending" }, initiator: "agent", input: { text: "Billing for Nimbus" },
  }));
  assert.match((await instructions("spawned"))!, /Nimbus/);
  await dispatch(makeMessageDispatchHookContext({
    thread: { id: "two", status: "idle" }, initiator: "system", input: { text: "Billing for Nimbus" },
  }));
  assert.ok(!await instructions("two"));
  await submit("ok");
  await submit("Billing for Nimbus", "visible", "join-turn");
  assert.equal(await instructions(), first);
  await submit("Billing for Nimbus");
  const next = await instructions();
  assert.match(next!, /Nimbus/);
  assert.doesNotMatch(next!, /Ngủ/);
  const preview = await harness.behavior.runCli(["preview-context", "Billing for Nimbus", "--json"]);
  assert.equal(JSON.parse(preview.stdout).instructions, next);
  await submit("Billing for Nimbus", "hidden");
  assert.ok(!await instructions());
  assert.ok(!await hasTool());
  assert.deepEqual(await lookup("Billing for Nimbus"), []);
  await submit("Billing for Nimbus");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60 * 60_000 });
  await submit("fix đê");
  assert.equal(await instructions(), next);
  assert.equal(db.prepare("SELECT node_ids FROM passive_context WHERE thread_id = 'one'").get().node_ids, '["billing"]');
  ({ harness } = await harness.lifecycle.reload(plugin));
  assert.equal(await instructions(), next);
  await harness.behavior.emitThreadEvent("thread.deleted", {
    thread: makeMessageDispatchHookContext({ thread: { id: "one" } }).thread,
  });
  assert.ok(!await instructions());
});
