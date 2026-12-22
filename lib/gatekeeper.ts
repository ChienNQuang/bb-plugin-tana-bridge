import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BB_BIN = process.env.BB_CLI || "bb";
let cachedScreenpipeToken: string | null = null;

function findScreenpipeBin(): string {
  const cliDir = join(homedir(), ".screenpipe", "cli");
  try {
    const versions = readdirSync(cliDir)
      .filter((v) => /^\d+\.\d+/.test(v))
      .sort()
      .reverse();
    if (versions[0]) {
      return join(cliDir, versions[0], "screenpipe");
    }
  } catch {
    // fallback to PATH
  }
  return "screenpipe";
}

async function getScreenpipeToken(): Promise<string | null> {
  if (cachedScreenpipeToken) return cachedScreenpipeToken;
  const out = await execText(findScreenpipeBin(), ["auth", "token"], 2_000);
  const tok = out?.trim().split(/\s+/).pop() ?? "";
  if (tok.length > 8) {
    cachedScreenpipeToken = tok;
    return tok;
  }
  return null;
}

function execText(
  cmd: string,
  args: string[],
  timeoutMs = 3_000,
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 512 * 1024 }, (err, stdout) => {
      if (err) {
        resolve(null);
        return;
      }
      resolve(stdout);
    });
  });
}

export async function getMacIdleSeconds(): Promise<number | null> {
  if (process.platform !== "darwin") return null;
  const out = await execText("/usr/sbin/ioreg", ["-c", "IOHIDSystem"]);
  if (!out) return null;
  const match = out.match(/"HIDIdleTime"\s*=\s*(\d+)/);
  if (!match) return null;
  const nanos = Number(match[1]);
  if (!Number.isFinite(nanos)) return null;
  return Math.floor(nanos / 1_000_000_000);
}

export async function getActivePushChannels(): Promise<string[]> {
  const out = await execText(BB_BIN, ["push-notifications", "status", "--json"], 4_000);
  if (!out) return [];
  try {
    const parsed = JSON.parse(out) as { activeChannels?: unknown };
    return Array.isArray(parsed.activeChannels)
      ? parsed.activeChannels.filter((c): c is string => typeof c === "string")
      : [];
  } catch {
    return [];
  }
}

export async function detectActiveMeeting(): Promise<{
  inMeeting: boolean;
  reason: string | null;
}> {
  if (process.platform !== "darwin") {
    return { inMeeting: false, reason: null };
  }

  // Check active meeting windows/tabs via AppleScript (fast, zero-GPU, non-intrusive)
  const script = `
    set meetingHit to ""
    try
      tell application "System Events"
        set frontName to name of first application process whose frontmost is true
        set procNames to name of every application process
      end tell
      if procNames contains "zoom.us" then
        tell application "System Events"
          tell process "zoom.us"
            repeat with w in windows
              if (name of w) contains "Zoom Meeting" then return "zoom"
            end repeat
          end tell
        end tell
      end if
      if procNames contains "Slack" then
        tell application "System Events"
          tell process "Slack"
            repeat with w in windows
              if (name of w) contains "Huddle" then return "slack-huddle"
            end repeat
          end tell
        end tell
      end if
      if procNames contains "Google Chrome" then
        tell application "Google Chrome"
          repeat with w in windows
            repeat with t in tabs of w
              if (URL of t) contains "meet.google.com/" and (URL of t) is not "https://meet.google.com/" then return "google-meet-chrome"
            end repeat
          end repeat
        end tell
      end if
      if procNames contains "Arc" then
        tell application "Arc"
          repeat with w in windows
            repeat with t in tabs of w
              if (URL of t) contains "meet.google.com/" and (URL of t) is not "https://meet.google.com/" then return "google-meet-arc"
            end repeat
          end repeat
        end tell
      end if
    end try
    return meetingHit
  `;
  const out = await execText("/usr/bin/osascript", ["-e", script], 2_500);
  const hit = out?.trim() ?? "";
  if (hit) {
    return { inMeeting: true, reason: hit };
  }
  return { inMeeting: false, reason: null };
}

export interface ScreenpipeSnippet {
  appName: string;
  windowName: string;
  timestamp: string;
  textExcerpt: string;
}

export async function fetchRecentScreenpipeOcr(
  baseUrl: string,
  minutesBack = 30,
): Promise<ScreenpipeSnippet[] | null> {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const startTime = new Date(Date.now() - minutesBack * 60_000).toISOString();
  const url = `${trimmed}/search?content_type=ocr&limit=10&start_time=${encodeURIComponent(startTime)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_000);
  try {
    const token = await getScreenpipeToken();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      data?: Array<{
        type?: string;
        content?: {
          app_name?: string;
          window_name?: string;
          timestamp?: string;
          text?: string;
        };
      }>;
    };
    const rows = Array.isArray(body.data) ? body.data : [];
    const seen = new Set<string>();
    const snippets: ScreenpipeSnippet[] = [];
    for (const row of rows) {
      const c = row.content;
      if (!c) continue;
      const appName = c.app_name ?? "Unknown";
      const windowName = c.window_name ?? "";
      const key = `${appName}::${windowName}`;
      if (seen.has(key)) continue;
      seen.add(key);
      snippets.push({
        appName,
        windowName,
        timestamp: c.timestamp ?? "",
        textExcerpt: (c.text ?? "").replace(/\s+/g, " ").trim().slice(0, 240),
      });
      if (snippets.length >= 5) break;
    }
    return snippets;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function isInSleepWindow(
  hour: number,
  sleepStartHour: number,
  sleepEndHour: number,
): boolean {
  if (sleepStartHour === sleepEndHour) return false;
  if (sleepStartHour < sleepEndHour) {
    return hour >= sleepStartHour && hour < sleepEndHour;
  }
  return hour >= sleepStartHour || hour < sleepEndHour;
}
