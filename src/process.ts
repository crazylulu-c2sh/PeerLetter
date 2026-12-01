import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

export interface ProcessInfo { pid: number; ppid: number; start: string | null; name: string; cwd?: string; state?: string }

// detail: also look up cwd (Linux) or name and parent (elsewhere, through ps). Liveness checks pass false.
export function processInfo(pid: number, detail = true): ProcessInfo | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = stat.lastIndexOf(")");
    const fields = stat.slice(end + 2).split(" ");
    let cwd: string | undefined;
    if (detail) try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch { /* Not always accessible. */ }
    return { pid, ppid: Number(fields[1]), start: fields[19], name: stat.slice(stat.indexOf("(") + 1, end), cwd, state: fields[0] };
  } catch {
    if (process.platform === "linux") return undefined;
    try { process.kill(pid, 0); } catch { return undefined; }
    // Without /proc the start time stays unknown, so liveness keeps its PID-only meaning.
    const row = detail ? psTable()?.get(pid) : undefined;
    return { pid, ppid: row?.ppid ?? (pid === process.pid ? process.ppid : 0), start: null, name: row?.name ?? "" };
  }
}

// One ps call for every process, for platforms without /proc (macOS, BSD).
// A short cache folds the several lookups one startup makes into one call;
// callers still check liveness separately.
let psCache: { at: number; table: Map<number, { ppid: number; name: string }> } | undefined;
function psTable(): Map<number, { ppid: number; name: string }> | undefined {
  if (psCache && Date.now() - psCache.at < 2000) return psCache.table;
  try {
    const table = new Map<number, { ppid: number; name: string }>();
    for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*?)\s*$/.exec(line);
      if (match) table.set(Number(match[1]), { ppid: Number(match[2]), name: path.basename(match[3]!) });
    }
    psCache = { at: Date.now(), table };
    return table;
  } catch { return undefined; }
}

export interface ProcessStatus { pid: number | null; state?: string; alive: boolean; stopped: boolean }

export function processStatus(pid: number | null, start: string | null): ProcessStatus {
  const info = pid ? processInfo(pid,false) : undefined;
  const alive = !!info && info.state !== "Z" && info.state !== "X" && (!start || info.start === start);
  // Only a positively identified job-control stop can authorize a takeover.
  // Tracing stops (t) may last just one syscall; unknown start times cannot rule out PID reuse.
  const stopped = alive && !!start && info?.start === start && info.state === "T";
  return {pid,state:info?.state,alive,stopped};
}

export function isProcessAlive(pid: number | null, start: string | null): boolean {
  return processStatus(pid,start).alive;
}

// Linux /proc only. A stop changes availability; only a claim revokes ownership.
export function isProcessStopped(pid: number | null, start: string | null): boolean {
  return processStatus(pid,start).stopped;
}

export function describeProcess(status: ProcessStatus, prefix = ""): string {
  const states: Record<string,string> = {R:"running",S:"sleeping",D:"waiting",T:"job-control stop",t:"tracing stop",Z:"zombie",X:"dead"};
  const state = status.state ? `${status.state} (${states[status.state] || "unknown"})` : "unknown";
  return `${prefix}pid=${status.pid ?? "unknown"}, ${prefix}state=${state}`;
}

// Off Linux the chain comes from ps. It only changes when an ancestor exits, so a cached
// chain is reused for a while as long as every member is still alive (kill 0, no spawn).
// EPERM still means the process exists (for example a root-owned sshd above the shell).
function exists(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}
const chainCache = new Map<number, { at: number; list: ProcessInfo[] }>();
export function ancestors(pid = process.ppid): ProcessInfo[] {
  const linux = process.platform === "linux";
  const cached = linux ? undefined : chainCache.get(pid);
  if (cached && Date.now() - cached.at < 30000 && cached.list.every(p => exists(p.pid))) return cached.list.map(p => ({ ...p }));
  const list: ProcessInfo[] = [];
  const seen = new Set<number>();
  const start = pid;
  const table = linux ? undefined : psTable();
  while (pid > 1 && list.length < 12 && !seen.has(pid)) {
    seen.add(pid);
    const row = table?.get(pid);
    const info = row ? { pid, ppid: row.ppid, start: null, name: row.name } : processInfo(pid);
    if (!info) break;
    list.push(info);
    pid = info.ppid;
  }
  if (table) chainCache.set(start, { at: Date.now(), list: list.map(p => ({ ...p })) });
  return list;
}

export function agentKind(value = ""): string {
  const lower = value.toLowerCase();
  if (lower.includes("claude")) return "claude";
  if (lower.includes("codex")) return "codex";
  if (lower === "pi" || lower.includes("pi-coding") || lower.includes("pi-agent")) return "pi";
  return "agent";
}

export function hostProcess(kind: string): ProcessInfo | undefined {
  const list = ancestors();
  return list.find(p => agentKind(p.name) === kind) || list[0];
}

export function claudeSession(): { session_id?: string; cwd?: string; host_pid?: number; updated_at?: number } | undefined {
  const home = process.env.PEERLETTER_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || "", ".claude");
  // The inherited environment is a startup snapshot. /resume and /clear keep
  // subprocesses alive, while Claude updates the registry for its own host PID.
  for (const p of ancestors().filter(p => agentKind(p.name) === "claude")) {
    try {
      const file=path.join(home,"sessions",`${p.pid}.json`);
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof data.sessionId === "string") return { session_id: data.sessionId,
        cwd: typeof data.cwd === "string" ? data.cwd : undefined, host_pid: p.pid,updated_at:fs.statSync(file).mtimeMs };
    } catch { /* Registry is optional; no tokens or socket details are read. */ }
  }
  return process.env.CLAUDE_CODE_SESSION_ID ? {session_id:process.env.CLAUDE_CODE_SESSION_ID} : undefined;
}
