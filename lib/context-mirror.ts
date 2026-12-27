import type { ContextNode } from "./passive-context.js";

type Call = (tool: string, args: Record<string, unknown>) => Promise<string>;
type Entry = ContextNode & { links: string[]; children: string[]; reference?: string };
const identifier = /<!-- node-id: ([\w-]+) -->/;
const relative = /^(Today|Yesterday|Tomorrow),\s*/i;
const unsafe = /missing nodes|duplicate references|private|confidential|sensitive|(?:\d[ .-]?){9,}|\S+@\S+\.\S+|password\s*[:=]|api[_ -]?key\s*[:=]/i;

function plain(text: string) {
  return text.replace(/<!--.*?-->|<[^>]+>/g, "")
    .replace(/\[\[date:(\d{4}-\d\d-\d\d)(?:T(\d\d:\d\d))?[^\]]*\]\]+/g, "$1 $2")
    .replace(/\[([^\]]+)\]\((?:tana|https?):[^)]*\)/g, "$1")
    .replace(relative, "").trim();
}

export function dailyPages(tree: string, now: number) {
  const pages: { id: string; date: number }[] = [];
  let year = "";
  for (const line of tree.split("\n")) {
    const heading = line.match(/^  - (\d{4})\b/);
    if (heading) year = heading[1];
    const day = line.match(/^      - .*?\b([A-Z][a-z]{2} \d{1,2})\b/);
    const id = line.match(identifier)?.[1];
    if (!year || !day || !id) continue;
    const date = Date.parse(day[1] + " " + year);
    if (date <= now && now - date < 14 * 86400000) pages.push({ id, date });
  }
  return pages.sort((a, b) => b.date - a.date).slice(0, 14);
}

export function parseTree(markdown: string, excluded: ReadonlySet<string>, day?: number, blocked = new Set<string>()) {
  const stack: Entry[] = [];
  const entries: Entry[] = [];
  let blockedDepth = Infinity;
  for (const line of markdown.split("\n")) {
    const match = line.match(/^( *)- (.*)$/);
    if (!match || match[1].length % 2) continue;
    const depth = match[1].length / 2;
    const text = match[2];
    const id = text.match(identifier)?.[1];
    if (depth > blockedDepth || (id && excluded.has(id)) ||
      Array.from(text.matchAll(/\]\(tana:([\w-]+)\)/g)).some(m => excluded.has(m[1]))) {
      if (id) blocked.add(id);
      blockedDepth = Math.min(depth, blockedDepth);
      continue;
    }
    blockedDepth = Infinity;
    if (depth > stack.length) continue;
    stack.length = depth;
    const parent = stack[depth - 1];
    const field = text.match(/^\*\*(?:project |task )?status\*\*:\s*(.*)$/i);
    if (field && parent) {
      const status = plain(field[1]);
      if (/^(active|done|paused|dropped|next|waiting|in progress|backlog|doing|review|cancelled)$/i.test(status)) parent.status = status;
      continue;
    }
    if (!id || /^\*\*.+?\*\*:/.test(text)) continue;
    const links = Array.from(text.matchAll(/\]\(tana:([\w-]+)\)/g), m => m[1]);
    const tags: string[] = [];
    const name = plain(text).replace(/^\[[ xX]\]\s*/, "")
      .replace(/(?:\s+#(?:\[\[.+?\]\]|[\p{L}\p{N}_/-]+))+$/u, suffix => {
        tags.push(...suffix.trim().split(/\s+#/).map(s => s.replace(/^#|\[\[|\]\]/g, "")));
        return "";
      }).trim();
    if (!name || unsafe.test(name.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d\s*\|/, "")) || unsafe.test(tags.join(" ")) ||
      /^(?:\S+\s+)?(?:\d+\.\s*)?(?:readwise|journals|archive|templates|saved searches)$/i.test(name)) continue;
    const row: Entry = {
      id, name: name.slice(0, 240), aliases: "", tags: tags.join(", "), source: "mirror", docType: "content",
      breadcrumb: stack.map(p => p.name.slice(0, 64)).join(" > "),
      parentId: parent?.id, createdAt: day, children: [], links,
      reference: /^\[.+?\]\(tana:[\w-]+\)\s*<!--/.test(text) ? links[0] : undefined,
      status: /^\[[xX]\]/.test(text) ? "Done" : undefined,
    };
    parent?.children.push(id);
    stack.push(row);
    entries.push(row);
  }
  return entries;
}

export function projectGraph(entries: Entry[]): ContextNode[] {
  const byId = new Map(entries.map(row => [row.id, row]));
  const inbound = new Map<string, number>();
  const recent = new Map<string, number>();
  for (const row of entries) {
    for (const id of new Set(row.links)) {
      inbound.set(id, (inbound.get(id) ?? 0) + 1);
      if (row.createdAt) recent.set(id, Math.max(recent.get(id) ?? 0, row.createdAt));
    }
  }
  const rows: ContextNode[] = [];
  for (const row of byId.values()) {
    if (row.reference || row.name.length > 160 || /^\d{4}-\d\d-\d\d\s/.test(row.name)) continue;
    if (row.createdAt && !row.parentId) {
      rows.push({
        id: row.id, name: new Date(row.createdAt).toLocaleDateString("sv-SE"), createdAt: row.createdAt,
        source: "mirror", tags: "Daily", aliases: "", breadcrumb: "", docType: "content",
        linked: 0, childrenPreview: [],
      });
      continue;
    }
    if (!row.parentId) continue;
    const linked = inbound.get(row.id) ?? 0;
    const dailyTopic = row.createdAt && row.children.length && !row.breadcrumb.includes(" > ");
    if (!dailyTopic && !/\b(project|area|task|person|decision|study)\b/i.test(row.tags) && row.children.length < 2 && !linked) continue;
    const { children, links, reference, ...node } = row;
    rows.push({
      ...node, linked, mentionedAt: recent.get(row.id),
      childrenPreview: children.filter(id => !byId.get(id)?.reference).slice(0, 5),
    });
  }
  return rows;
}

export async function crawlContext(call: Call, workspace: string, excluded: ReadonlySet<string>, now = Date.now()) {
  const workspaces: { id: string; homeNodeId: string }[] = JSON.parse(await call("list_workspaces", {}));
  const selected = workspace ? workspaces.find(w => w.id === workspace) : workspaces[0];
  if (!selected?.homeNodeId) throw new Error("Workspace not found");
  const { children, hasMore } = JSON.parse(await call("get_children", { nodeId: selected.homeNodeId, limit: 100 }));
  if (!Array.isArray(children) || !children.length || hasMore || children.length > 24) throw new Error("Incomplete root list");
  const read = async (id: string, depth: number) => {
    const tree = await call("read_node", { nodeId: id, maxDepth: depth, rawDates: true });
    if (tree.match(identifier)?.[1] !== id) throw new Error("Unexpected Tana tree root");
    return tree;
  };
  const pages: { id: string; depth: number; day?: number }[] = [];
  for (const root of children) {
    if (root.inTrash || excluded.has(root.id) || root.id.endsWith("_STASH") || /^(journals|readwise)$/i.test(root.name)) continue;
    if (root.docType === "journal") {
      const days = dailyPages(await read(root.id, 3), now);
      for (const day of days) pages.push({ id: day.id, depth: 6, day: day.date });
    } else if (root.docType === "content") {
      pages.push({ id: root.id, depth: 8 });
    }
  }
  const entries: Entry[] = [];
  const blocked = new Set(excluded);
  for (let i = 0; i < pages.length; i += 2) {
    const batch = pages.slice(i, i + 2);
    const trees = await Promise.all(batch.map(page => read(page.id, page.depth)));
    trees.forEach((tree, j) => entries.push(...parseTree(tree, excluded, batch[j].day, blocked)));
  }
  const dependents = new Map<string, string[]>();
  for (const row of entries) {
    for (const id of [row.parentId, ...row.links]) {
      if (!id) continue;
      const list = dependents.get(id) ?? [];
      list.push(row.id);
      dependents.set(id, list);
    }
  }
  for (const id of blocked) {
    for (const other of dependents.get(id) ?? []) blocked.add(other);
  }
  for (const row of entries) {
    if (!row.tags && !row.children.length && !row.reference && !dependents.has(row.id)
      && /^\d+\.\s/.test(row.name)) blocked.add(row.id);
  }
  const rows = projectGraph(entries.filter(row => !blocked.has(row.id)));
  if (!rows.length || rows.length > 10000) throw new Error("Unexpected graph size");
  return { workspaceId: selected.id, rows, blocked: [...blocked] };
}
