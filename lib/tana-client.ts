import { execFile } from "node:child_process";

export interface TanaSearchNode {
  id: string;
  name: string;
  breadcrumb?: Array<string | { name?: string }>;
  tags?: Array<{ id?: string; name?: string }>;
  docType?: string;
  description?: string;
  created?: string;
  inTrash?: boolean;
}

const BB_BIN = process.env.BB_CLI || "bb";

function runBbMcpCall(
  toolName: string,
  args: Record<string, unknown>,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<string> {
  const timeoutMs = options?.timeoutMs ?? 8_000;
  return new Promise((resolve, reject) => {
    const child = execFile(
      BB_BIN,
      ["mcp-gateway", "call", toolName, "--args", JSON.stringify(args), "--json"],
      {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        signal: options?.signal,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr?.trim() || error.message));
          return;
        }
        resolve(stdout);
      },
    );
    child.stdin?.end();
  });
}

function unwrapMcpText(rawStdout: string): string {
  const parsed = JSON.parse(rawStdout) as {
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
  const text = parsed.content?.map((c) => c.text ?? "").join("\n") ?? "";
  if (parsed.isError) {
    throw new Error(text || "Tana MCP tool returned error");
  }
  return text;
}

export function formatBreadcrumb(
  breadcrumb?: Array<string | { name?: string }>,
): string {
  if (!Array.isArray(breadcrumb) || breadcrumb.length === 0) return "";
  return breadcrumb
    .map((part) => (typeof part === "string" ? part : (part?.name ?? "")))
    .filter(Boolean)
    .join(" > ");
}

export function formatTags(tags?: Array<{ id?: string; name?: string }>): string {
  if (!Array.isArray(tags) || tags.length === 0) return "";
  return tags
    .map((t) => t?.name ?? "")
    .filter(Boolean)
    .join(", ");
}

export async function tanaSearchNodes(
  query: Record<string, unknown>,
  limit = 25,
  options?: { timeoutMs?: number; signal?: AbortSignal; workspaceId?: string },
): Promise<TanaSearchNode[]> {
  const raw = await runBbMcpCall(
    "tana_local__search_nodes",
    { query, limit, workspaceIds: options?.workspaceId ? [options.workspaceId] : undefined },
    options,
  );
  const text = unwrapMcpText(raw).trim();
  if (!text) return [];
  const parsed = JSON.parse(text) as unknown;
  if (!Array.isArray(parsed)) return [];
  return (parsed as TanaSearchNode[]).filter((n) => n && n.id && !n.inTrash);
}

export async function tanaReadNode(
  nodeId: string,
  maxDepth = 4,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<string> {
  const raw = await runBbMcpCall(
    "tana_local__read_node",
    { nodeId, maxDepth },
    options,
  );
  return unwrapMcpText(raw);
}

export async function tanaFirstWorkspaceId(
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<string | null> {
  const raw = await runBbMcpCall("tana_local__list_workspaces", {}, options);
  const text = unwrapMcpText(raw).trim();
  if (!text) return null;
  const parsed = JSON.parse(text) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const first = parsed[0] as { id?: unknown };
  return typeof first?.id === "string" ? first.id : null;
}

export async function tanaCallMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<string> {
  const raw = await runBbMcpCall(toolName, args, options);
  return unwrapMcpText(raw);
}

export async function tanaListTags(
  workspaceId: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<Array<{ id: string; name: string }>> {
  const raw = await runBbMcpCall(
    "tana_local__list_tags",
    { workspaceId, limit: 100 },
    options,
  );
  const text = unwrapMcpText(raw).trim();
  if (!text) return [];
  const parsed = JSON.parse(text) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter(
      (t): t is { id: string; name: string } =>
        Boolean(t && typeof t === "object" && "id" in t && "name" in t),
    )
    .map((t) => ({ id: String(t.id), name: String(t.name) }));
}
