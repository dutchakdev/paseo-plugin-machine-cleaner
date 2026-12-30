import { execFile } from "node:child_process";
import { constants, type StatsFs } from "node:fs";
import { access, lstat, opendir, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { DiskUsage } from "../shared/cleanup";

export const MAX_CONCURRENCY = 4;

/** Free blocks may include space reserved by the filesystem and unavailable to Paseo. */
export function diskUsageFromStats(
  { bsize, blocks, bfree, bavail }: Pick<StatsFs, "bsize" | "blocks" | "bfree" | "bavail">,
): DiskUsage | null {
  if (bsize <= 0 || blocks <= 0 || bfree < 0 || bfree > blocks) return null;
  return {
    totalBytes: blocks * bsize,
    usedBytes: (blocks - bfree) * bsize,
    availableBytes: Math.max(0, Math.min(bfree, bavail)) * bsize,
  };
}

export interface RunResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

export async function run(
  command: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<RunResult> {
  return new Promise<RunResult>((resolvePromise) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 20_000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...options.env },
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code?: number }).code ?? null)
            : error
              ? 1
              : 0;
        resolvePromise({ ok: !error, code, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  }).catch((error: unknown) => {
    // execFile can throw before registering its callback (e.g. spawn EINVAL on Windows).
    return { ok: false, code: null, stdout: "", stderr: errorMessage(error) };
  });
}

/** Runs tasks with a small concurrency cap so a big worktree root does not fork hundreds of git processes. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await task(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function realpathOr(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

const CASE_INSENSITIVE_PATHS = process.platform === "win32";

function comparablePath(path: string): string {
  const resolved = resolve(path);
  return CASE_INSENSITIVE_PATHS ? resolved.toLowerCase() : resolved;
}

export function isInside(child: string, parent: string): boolean {
  const normalizedParent = comparablePath(parent);
  const normalizedChild = comparablePath(child);
  return (
    normalizedChild === normalizedParent ||
    normalizedChild.startsWith(normalizedParent.endsWith(sep) ? normalizedParent : normalizedParent + sep)
  );
}

/** True when the path is excluded, inside an excluded folder, or contains one. */
export function isExcluded(path: string | null | undefined, exclusions: readonly string[]): boolean {
  if (!path || exclusions.length === 0) return false;
  return exclusions.some((excluded) => isInside(path, excluded) || isInside(excluded, path));
}

/** Portable fallback: walks the tree with opendir, skips symlinks, dedupes hard links. */
async function nodeDirectorySize(
  path: string,
  deadlineMs: number,
): Promise<{ bytes: number; complete: boolean }> {
  let bytes = 0;
  let complete = true;
  const seen = new Set<string>();
  const stack: string[] = [path];
  while (stack.length > 0) {
    if (Date.now() > deadlineMs) {
      complete = false;
      break;
    }
    const directory = stack.pop()!;
    let handle;
    try {
      handle = await opendir(directory);
    } catch {
      complete = false;
      continue;
    }
    for await (const entry of handle) {
      if (entry.isSymbolicLink()) continue;
      const child = join(directory, entry.name);
      if (entry.isDirectory()) {
        stack.push(child);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const info = await lstat(child);
        if (!info.isFile()) continue;
        if (info.nlink > 1) {
          const key = `${info.dev}:${info.ino}`;
          if (seen.has(key)) continue;
          seen.add(key);
        }
        bytes += info.size;
      } catch {
        complete = false;
      }
    }
  }
  return { bytes, complete };
}

/** True when any component between `base` and `path` is a symbolic link. */
export async function hasSymlinkBelow(base: string, path: string): Promise<boolean> {
  const root = resolve(base);
  let current = resolve(path);
  if (!isInside(current, root)) return true;
  while (current !== root) {
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) return true;
    } catch {
      return true;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

/**
 * Size in bytes. `du -sk` is portable across GNU and BSD but not Windows, so Windows and any
 * failed `du` fall back to a bounded Node walk. A partial walk is reported as incomplete rather
 * than silently trusted.
 */
export async function measureDirectory(
  path: string,
  timeoutMs: number,
): Promise<{ bytes: number; complete: boolean }> {
  const deadline = Date.now() + timeoutMs;
  if (process.platform !== "win32") {
    const duBudget = Math.max(2_000, Math.floor(timeoutMs / 2));
    const result = await run("du", ["-sk", path], { timeoutMs: duBudget });
    if (result.ok) {
      const match = /^(\d+)\s/m.exec(result.stdout);
      const kilobytes = match ? Number(match[1]) : 0;
      if (Number.isFinite(kilobytes)) return { bytes: kilobytes * 1024, complete: true };
    }
  }
  return nodeDirectorySize(path, deadline);
}

export async function dirSize(path: string, timeoutMs = 120_000): Promise<number> {
  return (await measureDirectory(path, timeoutMs)).bytes;
}

export async function subdirectories(path: string): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => join(path, entry.name))
      .sort();
  } catch {
    return [];
  }
}

export async function safeStat(path: string) {
  try {
    return await stat(path);
  } catch {
    return null;
  }
}

/** Expands a leading `~` and resolves the path. */
export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  if (path.startsWith("~\\")) return join(homedir(), path.slice(2));
  return resolve(path);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
