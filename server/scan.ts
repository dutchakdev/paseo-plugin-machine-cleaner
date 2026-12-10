import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, opendir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Artifact, ArtifactFact, CleanupGroup, ScanResult } from "../shared/cleanup";
import { formatBytes, formatWhen, isoToMs } from "../shared/format";
import type { CleanerSettings } from "../shared/settings";

/**
 * The slice of the Paseo SDK this plugin uses. Declared locally so the plugin bundle does not need
 * `@getpaseo/client` at build time; the daemon passes the real API, which is structurally compatible.
 */
export interface CleanerPaseo {
  workspaces: {
    list(options: { includeBackground: boolean }): Promise<{ entries: readonly unknown[] }>;
    ref(id: string): { archive(): Promise<{ error: string | null }> };
  };
  agents: {
    list(options: Record<string, never>): Promise<{ entries: readonly unknown[] }>;
  };
}

export interface ScanOptions {
  /** Rotated daemon logs older than this are junk. */
  logAgeMs: number;
  /** `config.json.bak*` copies older than this are junk. */
  backupAgeMs: number;
  /** A worktree touched this recently may still be mid-creation or mid-archive. */
  worktreeGraceMs: number;
  /** Compare `plugins/` with the registered plugin list. */
  scanPluginLeftovers: boolean;
  /** Deep scans measure package-manager and build caches. */
  scanCaches: boolean;
  largeFileThresholdBytes: number;
  largeFileRoots: string[];
  /** Absolute paths that must never be scanned or cleaned. */
  excludedPaths: string[];
}

const MB = 1024 * 1024;

export const DEFAULT_SCAN_OPTIONS: ScanOptions = {
  logAgeMs: 3 * 24 * 60 * 60 * 1000,
  backupAgeMs: 7 * 24 * 60 * 60 * 1000,
  worktreeGraceMs: 15 * 60 * 1000,
  scanPluginLeftovers: true,
  scanCaches: true,
  largeFileThresholdBytes: 500 * MB,
  largeFileRoots: ["~/Downloads", "~/Desktop"],
  excludedPaths: [],
};

export function scanOptionsFromSettings(values: CleanerSettings): ScanOptions {
  return {
    logAgeMs: values.logDays * 24 * 60 * 60 * 1000,
    backupAgeMs: values.backupDays * 24 * 60 * 60 * 1000,
    worktreeGraceMs: values.worktreeGraceMinutes * 60 * 1000,
    scanPluginLeftovers: values.scanPluginLeftovers,
    scanCaches: values.scanCaches,
    largeFileThresholdBytes: values.largeFileThresholdMB * MB,
    largeFileRoots: values.largeFileRoots
      .split(/[\n,]/)
      .map((root) => root.trim())
      .filter((root) => root.length > 0),
    excludedPaths: values.excludedPaths
      .split(/[\n,]/)
      .map((path) => path.trim())
      .filter((path) => path.length > 0)
      .map(expandHome),
  };
}

const MAX_CONCURRENCY = 4;
/** Names that rotate on their own; deleting them loses only older diagnostics. */
const ROTATED_LOG = /^\d{8}-\d{4}-\d{2}-daemon\.log$/;
/** A staging folder modified this recently may belong to an install that is still running. */
const STAGING_GRACE_MS = 15 * 60 * 1000;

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
  return new Promise((resolvePromise) => {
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

export function paseoHome(): string {
  const fromEnv = process.env.PASEO_HOME?.trim();
  return fromEnv ? resolve(fromEnv) : join(homedir(), ".paseo");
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
    normalizedChild.startsWith(normalizedParent + sep)
  );
}

/** True when the path is excluded, inside an excluded folder, or contains one. */
export function isExcluded(path: string | null | undefined, exclusions: readonly string[]): boolean {
  if (!path || exclusions.length === 0) return false;
  return exclusions.some((excluded) => isInside(path, excluded) || isInside(excluded, path));
}

export async function readConfig(home: string): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(join(home, "config.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function worktreesRoot(home: string, config?: Record<string, unknown>): Promise<string> {
  const resolvedConfig = config ?? (await readConfig(home));
  const worktrees = resolvedConfig.worktrees as { root?: unknown } | undefined;
  const configured = typeof worktrees?.root === "string" ? worktrees.root.trim() : "";
  if (configured) {
    return expandHome(configured);
  }
  return join(home, "worktrees");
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
async function measureDirectory(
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

async function dirSize(path: string, timeoutMs = 120_000): Promise<number> {
  return (await measureDirectory(path, timeoutMs)).bytes;
}

async function subdirectories(path: string): Promise<string[]> {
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

async function safeStat(path: string) {
  try {
    return await stat(path);
  } catch {
    return null;
  }
}

function fact(label: string, value: string, tone: ArtifactFact["tone"] = "default"): ArtifactFact {
  return { label, value, tone };
}

function isoFrom(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function modifiedFact(mtimeMs: number, now: number): ArtifactFact {
  return fact("Modified", formatWhen(mtimeMs, now), "muted");
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function firstTimestamp(...values: Array<string | null | undefined>): number | null {
  for (const value of values) {
    const ms = isoToMs(value);
    if (ms !== null) return ms;
  }
  return null;
}

/** Expands a leading `~` and resolves the path. */
export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  if (path.startsWith("~\\")) return join(homedir(), path.slice(2));
  return resolve(path);
}

interface GitInfo {
  repo: string | null;
  branch: string | null;
  baselineBranch: string | null;
  /** False when `git status` failed: the state is unknown, so it must not be treated as clean. */
  statusOk: boolean;
  dirty: boolean;
  dirtyFiles: number;
  stagedFiles: number;
  modifiedFiles: number;
  untrackedFiles: number;
  locked: boolean;
  mergedIntoHead: boolean;
  /** Commits reachable from the worktree branch but not from the baseline. */
  commitsAhead: number;
  /**
   * On a detached HEAD: commits that no branch, tag or remote reaches. Removing the worktree
   * leaves them reachable only through the reflog, so they count as data loss.
   */
  unreachableCommits: number;
  /** Ignored entries that are not rebuildable output, such as `.env` or local config. */
  ignoredFiles: number;
  /** Up to three ignored entry paths, for display. */
  ignoredSample: string[];
  lastCommitMs: number | null;
  lastCommitSubject: string | null;
}

function unknownGit(repo: string | null = null): GitInfo {
  return {
    repo,
    branch: null,
    baselineBranch: null,
    statusOk: false,
    dirty: false,
    dirtyFiles: 0,
    stagedFiles: 0,
    modifiedFiles: 0,
    untrackedFiles: 0,
    locked: false,
    mergedIntoHead: false,
    commitsAhead: 0,
    unreachableCommits: 0,
    ignoredFiles: 0,
    ignoredSample: [],
    lastCommitMs: null,
    lastCommitSubject: null,
  };
}

/**
 * Ignored paths that any build or install recreates. `git worktree remove` deletes ignored files
 * without asking, so everything else ignored (`.env`, local config, notes) is surfaced instead.
 */
const REBUILDABLE_SEGMENTS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".vite",
  ".expo",
  ".gradle",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  "DerivedData",
  "Pods",
  ".build",
]);
const REBUILDABLE_FILE = /(\.log|\.tsbuildinfo|\.pyc|\.pyo|^\.DS_Store|^Thumbs\.db)$/;

/** True when an ignored porcelain path (relative, `/` separated) is regenerated output. */
export function isRebuildableIgnored(path: string): boolean {
  const segments = path.replace(/\/+$/, "").split("/").filter(Boolean);
  if (segments.length === 0) return true;
  if (segments.some((segment) => REBUILDABLE_SEGMENTS.has(segment))) return true;
  return REBUILDABLE_FILE.test(segments[segments.length - 1]!);
}

/** Strips porcelain v1 quoting from a path (`"a b"` → `a b`). */
function unquotePorcelain(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  try {
    return JSON.parse(path) as string;
  } catch {
    return path.slice(1, -1);
  }
}

/**
 * The risk of removing a worktree. Uncommitted files and commits that nothing else reaches are
 * lost by removal; everything else (a branch with unmerged commits, ignored files) still needs a
 * look but survives elsewhere or is called out in the facts.
 */
export function worktreeRisk(git: Pick<GitInfo, "dirty" | "unreachableCommits">): Artifact["risk"] {
  return git.dirty || git.unreachableCommits > 0 ? "destructive" : "review";
}

export async function inspectWorktree(
  path: string,
  timeoutMs = 20_000,
  deadlineMs = Date.now() + 15_000,
): Promise<GitInfo> {
  const expired = () => Date.now() > deadlineMs;
  if (expired()) return unknownGit();

  const commonDir = await run("git", ["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeoutMs });
  const repo = commonDir.ok && commonDir.stdout.trim() ? dirname(commonDir.stdout.trim()) : null;
  if (expired()) return unknownGit(repo);

  const branchRun = await run("git", ["-C", path, "rev-parse", "--abbrev-ref", "HEAD"], { timeoutMs });
  const branch = branchRun.ok ? branchRun.stdout.trim() || null : null;
  if (expired()) return unknownGit(repo);

  const statusRun = await run(
    "git",
    ["-C", path, "status", "--porcelain", "--untracked-files=normal", "--ignored"],
    { timeoutMs: Math.max(timeoutMs, 5_000) },
  );
  if (expired()) return unknownGit(repo);
  const statusLines = statusRun.ok
    ? statusRun.stdout.split("\n").filter((line) => line.trim().length > 0)
    : [];
  let stagedFiles = 0;
  let modifiedFiles = 0;
  let untrackedFiles = 0;
  let dirtyFiles = 0;
  let ignoredFiles = 0;
  const ignoredSample: string[] = [];
  for (const line of statusLines) {
    if (line.startsWith("!!")) {
      const ignoredPath = unquotePorcelain(line.slice(3));
      if (isRebuildableIgnored(ignoredPath)) continue;
      ignoredFiles += 1;
      if (ignoredSample.length < 3) ignoredSample.push(ignoredPath);
      continue;
    }
    dirtyFiles += 1;
    if (line.startsWith("??")) {
      untrackedFiles += 1;
      continue;
    }
    if (line[0] !== " " && line[0] !== "?") stagedFiles += 1;
    if (line[1] !== " " && line[1] !== "?") modifiedFiles += 1;
  }
  const statusOk = statusRun.ok;
  const dirty = dirtyFiles > 0;

  const baselineRun = repo
    ? await run("git", ["-C", repo, "symbolic-ref", "--short", "HEAD"], { timeoutMs })
    : null;
  const baselineBranch = baselineRun?.ok ? baselineRun.stdout.trim() || null : null;
  const baseline = baselineBranch ?? "HEAD";

  const gitDirRun = await run("git", ["-C", path, "rev-parse", "--path-format=absolute", "--git-dir"], { timeoutMs });
  const gitDir = gitDirRun.ok ? gitDirRun.stdout.trim() : "";
  const locked = gitDir.length > 0 && (await exists(join(gitDir, "locked")));
  if (expired()) return unknownGit(repo);

  let mergedIntoHead = false;
  let commitsAhead = 0;
  if (repo && branch && branch !== "HEAD") {
    const mergedRun = await run("git", ["-C", repo, "merge-base", "--is-ancestor", branch, baseline], {
      timeoutMs,
    });
    mergedIntoHead = mergedRun.ok;
    const aheadRun = await run("git", ["-C", repo, "rev-list", "--count", `${baseline}..${branch}`], {
      timeoutMs,
    });
    const parsed = aheadRun.ok ? Number(aheadRun.stdout.trim()) : 0;
    commitsAhead = Number.isFinite(parsed) ? parsed : 0;
  }

  let unreachableCommits = 0;
  if (repo && branch === "HEAD") {
    // A detached HEAD has no branch to keep its commits once the worktree is gone.
    const unreachableRun = await run(
      "git",
      ["-C", path, "rev-list", "--count", "HEAD", "--not", "--branches", "--tags", "--remotes"],
      { timeoutMs },
    );
    const parsed = unreachableRun.ok ? Number(unreachableRun.stdout.trim()) : Number.NaN;
    if (!Number.isFinite(parsed)) {
      // Unknown reachability must not read as "nothing to lose".
      return { ...unknownGit(repo), branch };
    }
    unreachableCommits = parsed;
  }
  if (expired()) return unknownGit(repo);

  const logRun = await run("git", ["-C", path, "log", "-1", "--format=%ct%x00%s"], { timeoutMs });
  let lastCommitMs: number | null = null;
  let lastCommitSubject: string | null = null;
  if (logRun.ok && logRun.stdout.trim()) {
    const [unix, subject] = logRun.stdout.trim().split("\u0000");
    const seconds = Number(unix);
    if (Number.isFinite(seconds) && seconds > 0) lastCommitMs = seconds * 1000;
    lastCommitSubject = subject?.trim() || null;
  }
  return {
    repo,
    branch,
    baselineBranch,
    statusOk,
    dirty,
    dirtyFiles,
    stagedFiles,
    modifiedFiles,
    untrackedFiles,
    locked,
    mergedIntoHead,
    commitsAhead,
    unreachableCommits,
    ignoredFiles,
    ignoredSample,
    lastCommitMs,
    lastCommitSubject,
  };
}

interface WorkspaceLike {
  id: string;
  name?: string;
  title?: string | null;
  projectDisplayName?: string;
  projectRootPath?: string;
  workspaceDirectory?: string | null;
  /** The descriptor's `workspaceKind`; older daemons may omit it. */
  workspaceKind?: string;
  branch?: string | null;
  background?: boolean;
  createdAt?: string;
  activityAt?: string | null;
  lastUserMessageAt?: string | null;
}

function workspaceDirectory(workspace: WorkspaceLike): string | null {
  const directory =
    typeof workspace.workspaceDirectory === "string" && workspace.workspaceDirectory.length > 0
      ? workspace.workspaceDirectory
      : // A worktree lives beside its project, never at the project root: falling back would
        // protect the checkout while marking the real worktree as orphaned.
        workspace.workspaceKind === "worktree"
        ? null
        : typeof workspace.projectRootPath === "string" && workspace.projectRootPath.length > 0
          ? workspace.projectRootPath
          : null;
  return directory ? expandHome(directory) : null;
}

interface ReferencedDirectories {
  directories: Set<string>;
  /** False when a list call failed: orphan detection must not trust a partial reference set. */
  complete: boolean;
  warning: string | null;
}

async function collectReferencedDirectories(paseo: CleanerPaseo | null): Promise<ReferencedDirectories> {
  const directories = new Set<string>();
  if (!paseo) {
    return {
      directories,
      complete: false,
      warning: "Paseo SDK is unavailable; orphan worktree detection is disabled.",
    };
  }
  const warnings: string[] = [];
  let complete = true;
  try {
    const result = await paseo.workspaces.list({ includeBackground: true });
    for (const entry of result.entries) {
      const directory = workspaceDirectory(entry as unknown as WorkspaceLike);
      if (directory) directories.add(await realpathOr(directory));
    }
  } catch (error) {
    complete = false;
    warnings.push(`Could not list workspaces: ${errorMessage(error)}`);
  }
  try {
    const result = await paseo.agents.list({});
    for (const entry of result.entries) {
      // The directory response wraps each snapshot: `{ agent, project }`.
      const record = entry as unknown as {
        agent?: { cwd?: string | null; archivedAt?: string | null };
        cwd?: string | null;
        archivedAt?: string | null;
      };
      const agent = record.agent ?? record;
      if (agent.archivedAt) continue;
      if (typeof agent.cwd === "string" && agent.cwd.length > 0) {
        directories.add(await realpathOr(expandHome(agent.cwd)));
      }
    }
  } catch (error) {
    complete = false;
    warnings.push(`Could not list agents: ${errorMessage(error)}`);
  }
  if (!complete) {
    warnings.push("Orphan worktree detection was skipped because the active references are incomplete.");
  }
  return { directories, complete, warning: warnings.length > 0 ? warnings.join(" ") : null };
}

function isReferenced(candidate: string, referenced: Set<string>): boolean {
  const resolvedCandidate = resolve(candidate);
  for (const directory of referenced) {
    if (resolvedCandidate === directory) return true;
    if (resolvedCandidate.startsWith(directory + sep)) return true;
  }
  return false;
}

interface ScanBudget {
  deadline: number;
  timedOut: boolean;
}

async function collectOrphanWorktrees(
  root: string,
  referenced: Set<string>,
  now: number,
  graceMs: number,
  allowWorktrees: boolean,
  budget: ScanBudget,
): Promise<Artifact[]> {
  const artifacts: Artifact[] = [];
  const leftovers: Artifact[] = [];
  const owners = await subdirectories(root);
  const candidates: string[] = [];

  for (const owner of owners) {
    const slugs = await subdirectories(owner);
    if (slugs.length === 0) {
      const info = await safeStat(owner);
      if (!info) continue;
      if (now - info.mtimeMs < graceMs) continue;
      const bytes = await dirSize(owner, 5_000);
      const entries = await readdir(owner).catch(() => []);
      const hasFiles = entries.length > 0;
      leftovers.push({
        id: `directory:${owner}`,
        kind: "directory",
        title: basename(owner),
        detail: hasFiles
          ? "worktree folder left files behind · no workspace references it"
          : "empty worktree folder · no workspace references it",
        path: owner,
        bytes,
        bytesKnown: true,
        updatedAt: isoFrom(info.mtimeMs),
        facts: [
          modifiedFact(info.mtimeMs, now),
          fact("Contains", hasFiles ? `${entries.length} item${entries.length === 1 ? "" : "s"}` : "nothing", hasFiles ? "warning" : "muted"),
        ],
        risk: hasFiles ? "review" : "safe",
        selected: !hasFiles,
        meta: { entryCount: String(entries.length), mtimeMs: String(info.mtimeMs) },
      });
      continue;
    }
    for (const slug of slugs) {
      if (allowWorktrees) candidates.push(slug);
    }
  }

  const inspected = await mapLimit(candidates, MAX_CONCURRENCY, async (path) => {
    if (Date.now() > budget.deadline) {
      budget.timedOut = true;
      return null;
    }
    const resolved = await realpathOr(path);
    if (isReferenced(resolved, referenced)) return null;
    const info = await safeStat(path);
    if (!info) return null;
    if (now - info.mtimeMs < graceMs) return null;
    const itemDeadline = Math.min(budget.deadline, Date.now() + 5_000);
    const git = await inspectWorktree(path, 3_000, itemDeadline);
    const isGit = await exists(join(path, ".git"));
    return { path, info, git, bytes: 0, isGit };
  });

  for (const item of inspected) {
    if (!item) continue;
    const { path, info, git, bytes, isGit } = item;
    const slug = basename(path);
    const repoLabel = git.repo ? basename(git.repo) : "not a git worktree";
    const branchLabel = git.branch ? (git.branch === "HEAD" ? "detached HEAD" : git.branch) : "no branch";
    const flags: string[] = [];
    if (git.dirty) flags.push(`${git.dirtyFiles} uncommitted file${git.dirtyFiles === 1 ? "" : "s"}`);
    if (git.commitsAhead > 0) flags.push(`${git.commitsAhead} unmerged commit${git.commitsAhead === 1 ? "" : "s"}`);
    if (git.unreachableCommits > 0) {
      flags.push(`${git.unreachableCommits} commit${git.unreachableCommits === 1 ? "" : "s"} on no branch`);
    }
    if (git.ignoredFiles > 0) flags.push(`${git.ignoredFiles} ignored file${git.ignoredFiles === 1 ? "" : "s"}`);
    if (git.mergedIntoHead && git.branch && git.branch !== "HEAD") flags.push("merged");
    const lastChangeMs = Math.max(info.mtimeMs, git.lastCommitMs ?? 0);
    const facts: ArtifactFact[] = [fact("Folder changed", formatWhen(info.mtimeMs, now), "muted")];
    if (git.lastCommitMs !== null) {
      facts.push(fact("Last commit", formatWhen(git.lastCommitMs, now), "muted"));
    }
    if (git.lastCommitSubject) {
      facts.push(fact("Commit", truncate(git.lastCommitSubject, 64), "muted"));
    }
    if (git.branch) facts.push(fact("Branch", git.branch, "muted"));
    if (git.baselineBranch) facts.push(fact("Compared to", git.baselineBranch, "muted"));
    if (git.locked) facts.push(fact("Locked", "unlock first", "warning"));
    if (!git.statusOk && git.repo) {
      facts.push(fact("Git status", "unavailable", "danger"));
    }
    if (git.dirtyFiles > 0) {
      facts.push(
        fact("Uncommitted", `${git.dirtyFiles} file${git.dirtyFiles === 1 ? "" : "s"}`, "danger"),
      );
    }
    if (git.stagedFiles + git.modifiedFiles + git.untrackedFiles > 0) {
      const parts = [
        git.stagedFiles > 0 ? `${git.stagedFiles} staged` : null,
        git.modifiedFiles > 0 ? `${git.modifiedFiles} modified` : null,
        git.untrackedFiles > 0 ? `${git.untrackedFiles} untracked` : null,
      ].filter((part): part is string => part !== null);
      facts.push(fact("Changes", parts.join(" · "), "danger"));
    }
    if (git.commitsAhead > 0) {
      facts.push(
        fact("Unmerged", `${git.commitsAhead} commit${git.commitsAhead === 1 ? "" : "s"}`, "warning"),
      );
    }
    if (git.unreachableCommits > 0) {
      facts.push(
        fact(
          "Detached",
          `${git.unreachableCommits} commit${git.unreachableCommits === 1 ? "" : "s"} on no branch`,
          "danger",
        ),
      );
    }
    if (git.ignoredFiles > 0) {
      const more = git.ignoredFiles > git.ignoredSample.length ? ` +${git.ignoredFiles - git.ignoredSample.length}` : "";
      facts.push(fact("Ignored", `${git.ignoredSample.join(", ")}${more}`, "warning"));
    }
    if (git.mergedIntoHead) facts.push(fact("Merged", "yes", "success"));
    artifacts.push({
      id: `worktree:${path}`,
      kind: "worktree",
      title: slug,
      detail: [repoLabel, branchLabel, ...flags].join(" · "),
      path,
      bytes,
      bytesKnown: false,
      updatedAt: isoFrom(lastChangeMs),
      facts,
      risk: worktreeRisk(git),
      // Uncommitted work, unknown Git state, a lock, commits outside the baseline or on no branch,
      // and ignored files that are not build output all need a deliberate pick.
      selected:
        git.statusOk &&
        !git.dirty &&
        !git.locked &&
        git.commitsAhead === 0 &&
        git.unreachableCommits === 0 &&
        git.ignoredFiles === 0,
      meta: {
        repo: git.repo ?? "",
        branch: git.branch ?? "",
        dirty: git.dirty ? "1" : "0",
        dirtyFiles: String(git.dirtyFiles),
        stagedFiles: String(git.stagedFiles),
        modifiedFiles: String(git.modifiedFiles),
        untrackedFiles: String(git.untrackedFiles),
        statusOk: git.statusOk ? "1" : "0",
        isGit: isGit ? "1" : "0",
        locked: git.locked ? "1" : "0",
        baseline: git.baselineBranch ?? "",
        commitsAhead: String(git.commitsAhead),
        unreachableCommits: String(git.unreachableCommits),
        ignoredFiles: String(git.ignoredFiles),
        merged: git.mergedIntoHead ? "1" : "0",
        lastCommitAt: git.lastCommitMs === null ? "" : new Date(git.lastCommitMs).toISOString(),
        ageMs: String(now - info.mtimeMs),
      },
    });
  }
  return [...leftovers, ...artifacts];
}

/** Folders whose children are usually mount points of removable or network volumes. */
const MOUNT_PARENTS = /^(\/Volumes|\/mnt|\/media|\/media\/[^/]+|\/run\/media\/[^/]+)$/;

/**
 * Why a missing workspace folder may still exist elsewhere, or null when it looks deleted. A folder
 * whose parent is gone too, or that sits at a volume mount point, is more likely on a drive that is
 * not mounted right now than deleted.
 */
export async function missingVolumeReason(directory: string): Promise<string | null> {
  const parent = dirname(directory);
  if (parent !== directory && !(await exists(parent))) return "parent folder is missing too";
  if (MOUNT_PARENTS.test(parent.replace(/\\/g, "/"))) return "sits where a drive is mounted";
  return null;
}

async function collectBrokenWorkspaces(paseo: CleanerPaseo | null): Promise<Artifact[]> {
  if (!paseo) return [];
  let entries: WorkspaceLike[] = [];
  try {
    const result = await paseo.workspaces.list({ includeBackground: true });
    entries = result.entries as unknown as WorkspaceLike[];
  } catch {
    return [];
  }
  const checks = await mapLimit(entries, 8, async (workspace) => {
    const directory = workspaceDirectory(workspace);
    if (!directory) return null;
    if (await exists(directory)) return null;
    return { workspace, directory, unmounted: await missingVolumeReason(directory) };
  });
  const artifacts: Artifact[] = [];
  for (const hit of checks) {
    if (!hit) continue;
    const { workspace, directory, unmounted } = hit;
    const activeMs = firstTimestamp(workspace.activityAt, workspace.lastUserMessageAt, workspace.createdAt);
    const createdMs = firstTimestamp(workspace.createdAt);
    const facts: ArtifactFact[] = [];
    if (activeMs !== null) facts.push(fact("Last active", formatWhen(activeMs, Date.now()), "warning"));
    if (createdMs !== null) facts.push(fact("Created", formatWhen(createdMs, Date.now()), "muted"));
    if (workspace.projectDisplayName) facts.push(fact("Project", workspace.projectDisplayName, "muted"));
    if (workspace.workspaceKind) facts.push(fact("Kind", workspace.workspaceKind, "muted"));
    if (unmounted) facts.push(fact("Drive", `${unmounted}; it may be unmounted`, "warning"));
    artifacts.push({
      id: `workspace:${workspace.id}`,
      kind: "workspace",
      title: workspace.title?.trim() || workspace.name?.trim() || workspace.id,
      detail: unmounted
        ? `${directory} is not reachable · ${unmounted}; mount the drive if the project lives there`
        : `${directory} is gone · archive clears the sidebar entry`,
      path: directory,
      bytes: 0,
      bytesKnown: true,
      updatedAt: isoFrom(activeMs),
      facts,
      // A project on an unplugged drive is not broken: leave the choice to the user.
      risk: unmounted ? "review" : "safe",
      selected: unmounted === null,
      meta: { workspaceId: workspace.id },
    });
  }
  return artifacts;
}

interface BranchRow {
  name: string;
  lastCommitMs: number;
}

async function collectReposFromWorktrees(
  root: string,
  extraRepos: readonly string[],
  budget: ScanBudget,
): Promise<string[]> {
  const repos = new Set<string>();
  for (const repo of extraRepos) {
    if (repo) repos.add(await realpathOr(repo));
  }
  const slugs: string[] = [];
  for (const owner of await subdirectories(root)) slugs.push(...(await subdirectories(owner)));
  const commonDirs = await mapLimit(slugs, MAX_CONCURRENCY, async (slug) => {
    if (Date.now() > budget.deadline) {
      budget.timedOut = true;
      return null;
    }
    const commonDir = await run("git", ["-C", slug, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      timeoutMs: 3_000,
    });
    return commonDir.ok && commonDir.stdout.trim() ? realpathOr(dirname(commonDir.stdout.trim())) : null;
  });
  for (const repo of commonDirs) if (repo) repos.add(repo);
  return [...repos];
}

async function collectBranches(repos: readonly string[], budget: ScanBudget): Promise<Artifact[]> {
  const artifacts: Artifact[] = [];
  const now = Date.now();
  const perRepo = await mapLimit(repos.slice(0, 30), 3, async (repo) => {
    if (Date.now() > budget.deadline) {
      budget.timedOut = true;
      return [];
    }
    const worktreeRun = await run("git", ["-C", repo, "worktree", "list", "--porcelain"], { timeoutMs: 5_000 });
    if (!worktreeRun.ok) return [];
    const checkedOut = new Set<string>();
    for (const line of worktreeRun.stdout.split("\n")) {
      if (line.startsWith("branch refs/heads/")) {
        checkedOut.add(line.slice("branch refs/heads/".length).trim());
      }
    }
    const headRun = await run("git", ["-C", repo, "symbolic-ref", "--short", "HEAD"], { timeoutMs: 5_000 });
    const currentBranch = headRun.ok ? headRun.stdout.trim() : null;

    const refRun = await run("git", [
      "-C",
      repo,
      "for-each-ref",
      "--format=%(refname:short)|%(upstream:track)|%(committerdate:unix)",
      "refs/heads",
    ], { timeoutMs: 5_000 });
    if (!refRun.ok) return [];
    const rows: BranchRow[] = [];
    const goneRows: BranchRow[] = [];
    for (const line of refRun.stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [name, track, unix] = trimmed.split("|");
      if (!name) continue;
      const row = { name, lastCommitMs: unix ? Number(unix) * 1000 : 0 };
      rows.push(row);
      if (track?.includes("[gone]")) goneRows.push(row);
    }

    const mergedChecks = await mapLimit(goneRows, MAX_CONCURRENCY, async (row) => {
      if (row.name === currentBranch || checkedOut.has(row.name)) return null;
      const merged = await run("git", ["-C", repo, "merge-base", "--is-ancestor", row.name, "HEAD"], {
        timeoutMs: 5_000,
      });
      return merged.ok ? row : null;
    });

    return mergedChecks
      .filter((row): row is BranchRow => row !== null)
      .map<Artifact>((row) => ({
        id: `branch:${repo}#${row.name}`,
        kind: "branch",
        title: row.name,
        detail: `${basename(repo)} · upstream deleted · merged into current HEAD`,
        path: null,
        bytes: 0,
        bytesKnown: true,
        updatedAt: row.lastCommitMs > 0 ? isoFrom(row.lastCommitMs) : null,
        facts: [
          ...(row.lastCommitMs > 0 ? [fact("Last commit", formatWhen(row.lastCommitMs, now), "muted")] : []),
          fact("Repo", basename(repo), "muted"),
          fact("Upstream", "deleted", "warning"),
          fact("Merged", "into HEAD", "success"),
          fact("Disk", "ref only, no files", "muted"),
        ],
        risk: "review",
        selected: false,
        meta: { repo, branch: row.name },
      }));
  });
  for (const list of perRepo) artifacts.push(...list);
  return artifacts;
}

async function collectJunk(
  home: string,
  now: number,
  logAgeMs: number,
  backupAgeMs: number,
): Promise<Artifact[]> {
  const artifacts: Artifact[] = [];
  const backups: Array<{ fullPath: string; name: string; mtimeMs: number; size: number }> = [];

  const homeEntries = await readdir(home, { withFileTypes: true }).catch(() => []);
  for (const entry of homeEntries) {
    if (!entry.isFile()) continue;
    const fullPath = join(home, entry.name);
    const info = await safeStat(fullPath);
    if (!info) continue;

    if (ROTATED_LOG.test(entry.name) || entry.name === "daemon.log.txt") {
      if (now - info.mtimeMs < logAgeMs) continue;
      artifacts.push({
        id: `log:${fullPath}`,
        kind: "log",
        title: entry.name,
        detail: `rotated daemon log · ${formatAgeShort(now - info.mtimeMs)}`,
        path: fullPath,
        bytes: info.size,
        bytesKnown: true,
        updatedAt: isoFrom(info.mtimeMs),
        facts: [modifiedFact(info.mtimeMs, now), fact("Kind", "rotated daemon log", "muted")],
        risk: "safe",
        selected: true,
        meta: {},
      });
      continue;
    }

    if (entry.name.startsWith("config.json.bak") && now - info.mtimeMs >= backupAgeMs) {
      backups.push({ fullPath, name: entry.name, mtimeMs: info.mtimeMs, size: info.size });
    }
  }

  // Keep the newest backup even when it is old: it is the recovery point if config.json is broken.
  backups.sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const backup of backups.slice(1)) {
    artifacts.push({
      id: `backup:${backup.fullPath}`,
      kind: "backup",
      title: backup.name,
      detail: `config backup · ${formatAgeShort(now - backup.mtimeMs)}`,
      path: backup.fullPath,
      bytes: backup.size,
      bytesKnown: true,
      updatedAt: isoFrom(backup.mtimeMs),
      facts: [modifiedFact(backup.mtimeMs, now), fact("Kind", "config backup", "muted")],
      risk: "safe",
      selected: true,
      meta: {},
    });
  }

  const staging = join(home, "plugins", ".staging");
  const stagingStat = await safeStat(staging);
  if (stagingStat && now - stagingStat.mtimeMs >= STAGING_GRACE_MS) {
    const bytes = await dirSize(staging);
    if (bytes > 0) {
      artifacts.push({
        id: `staging:${staging}`,
        kind: "staging",
        title: "plugins/.staging",
        detail: `abandoned plugin install staging · ${formatAgeShort(now - stagingStat.mtimeMs)}`,
        path: staging,
        bytes,
        bytesKnown: true,
        updatedAt: isoFrom(stagingStat.mtimeMs),
        facts: [modifiedFact(stagingStat.mtimeMs, now), fact("Kind", "plugin staging", "muted")],
        risk: "safe",
        selected: true,
        meta: {},
      });
    }
  }

  return artifacts;
}

interface CacheDefinition {
  id: string;
  label: string;
  tool: string;
  hint: string;
  /** Caches that can hold local installs are review-only. */
  risk?: "safe" | "review";
  /**
   * The tool hard-links or clones files from this cache into `node_modules`. Blocks a project still
   * uses stay allocated after the cache is emptied, so the freed space can be far below the size.
   */
  sharedWithProjects?: boolean;
  /** Command that prints the cache path; tried before the fallbacks. */
  command?: { bin: string; args: string[]; child?: string };
  candidates: string[];
}

const IS_WINDOWS = process.platform === "win32";
const LOCAL_APP_DATA = process.env.LOCALAPPDATA;
const XDG_CACHE_HOME = process.env.XDG_CACHE_HOME;

const homePath = (...segments: string[]) => join(homedir(), ...segments);
const winLocal = (...segments: string[]) =>
  LOCAL_APP_DATA ? join(LOCAL_APP_DATA, ...segments) : "";
const xdgCache = (...segments: string[]) =>
  XDG_CACHE_HOME ? join(XDG_CACHE_HOME, ...segments) : "";

const CACHE_DEFINITIONS: readonly CacheDefinition[] = [
  {
    id: "npm",
    label: "npm cache",
    tool: "npm",
    hint: "re-downloaded on the next install",
    command: { bin: "npm", args: ["config", "get", "cache"], child: "_cacache" },
    candidates: [homePath(".npm", "_cacache"), winLocal("npm-cache", "_cacache")],
  },
  {
    id: "pnpm",
    label: "pnpm store",
    tool: "pnpm",
    hint: "rebuilt on the next pnpm install",
    sharedWithProjects: true,
    command: { bin: "pnpm", args: ["store", "path"] },
    candidates: [
      homePath(".local", "share", "pnpm", "store"),
      homePath("Library", "pnpm", "store"),
      homePath(".pnpm-store"),
      winLocal("pnpm", "store"),
    ],
  },
  {
    id: "bun",
    label: "Bun install cache",
    tool: "bun",
    hint: "re-downloaded on the next bun install",
    sharedWithProjects: true,
    candidates: [homePath(".bun", "install", "cache")],
  },
  {
    id: "yarn",
    label: "Yarn cache",
    tool: "yarn",
    hint: "re-downloaded on the next yarn install",
    command: { bin: "yarn", args: ["cache", "dir"] },
    candidates: [
      homePath("Library", "Caches", "Yarn"),
      homePath(".cache", "yarn"),
      winLocal("Yarn", "Cache"),
      winLocal("Yarn", "Berry"),
    ],
  },
  {
    id: "pip",
    label: "pip cache",
    tool: "pip",
    hint: "re-downloaded on the next pip install",
    command: { bin: "pip", args: ["cache", "dir"] },
    candidates: [
      homePath(".cache", "pip"),
      homePath("Library", "Caches", "pip"),
      winLocal("pip", "Cache"),
    ],
  },
  {
    id: "uv",
    label: "uv cache",
    tool: "uv",
    hint: "re-downloaded on the next uv sync",
    command: { bin: "uv", args: ["cache", "dir"] },
    candidates: [
      homePath(".cache", "uv"),
      homePath("Library", "Caches", "uv"),
      winLocal("uv", "cache"),
    ],
  },
  {
    id: "poetry",
    label: "Poetry cache",
    tool: "Poetry",
    hint: "packages are downloaded again on the next install",
    candidates: [
      homePath("Library", "Caches", "pypoetry"),
      homePath(".cache", "pypoetry"),
      winLocal("pypoetry", "Cache"),
    ],
  },
  {
    id: "turbo",
    label: "Turbo cache",
    tool: "turbo",
    hint: "the next turbo run builds instead of replaying",
    candidates: [homePath(".cache", "turbo"), winLocal("turbo")],
  },
  {
    id: "cargo",
    label: "Cargo registry cache",
    tool: "cargo",
    hint: "re-downloaded on the next cargo build",
    candidates: [homePath(".cargo", "registry")],
  },
  {
    id: "go-build",
    label: "Go build cache",
    tool: "go",
    hint: "the next go build starts cold",
    command: { bin: "go", args: ["env", "GOCACHE"] },
    candidates: [
      homePath(".cache", "go-build"),
      homePath("Library", "Caches", "go-build"),
      winLocal("go-build"),
    ],
  },
  {
    id: "go-mod",
    label: "Go module cache",
    tool: "go",
    hint: "modules are downloaded again on the next build",
    command: { bin: "go", args: ["env", "GOMODCACHE"] },
    candidates: [homePath("go", "pkg", "mod")],
  },
  {
    id: "gradle",
    label: "Gradle caches",
    tool: "Gradle",
    hint: "the next Gradle build re-resolves dependencies",
    candidates: [homePath(".gradle", "caches")],
  },
  {
    id: "xcode-derived",
    label: "Xcode DerivedData",
    tool: "Xcode",
    hint: "the next Xcode build is a full rebuild",
    candidates: [homePath("Library", "Developer", "Xcode", "DerivedData")],
  },
  {
    id: "xcode-archives",
    label: "Xcode Archives",
    tool: "Xcode",
    hint: "release archives; keep anything you may ship again",
    risk: "review",
    candidates: [homePath("Library", "Developer", "Xcode", "Archives")],
  },
  {
    id: "cocoapods",
    label: "CocoaPods cache",
    tool: "CocoaPods",
    hint: "pods are downloaded again on the next install",
    candidates: [homePath("Library", "Caches", "CocoaPods")],
  },
  {
    id: "swiftpm",
    label: "Swift Package Manager cache",
    tool: "SwiftPM",
    hint: "packages are fetched again on the next resolve",
    candidates: [homePath("Library", "Caches", "org.swift.swiftpm")],
  },
  {
    id: "homebrew",
    label: "Homebrew cache",
    tool: "Homebrew",
    hint: "bottles are downloaded again on the next install",
    candidates: [homePath("Library", "Caches", "Homebrew"), homePath(".cache", "Homebrew")],
  },
  {
    id: "playwright",
    label: "Playwright browsers",
    tool: "Playwright",
    hint: "browsers are downloaded again on the next test run",
    candidates: [
      homePath("Library", "Caches", "ms-playwright"),
      homePath(".cache", "ms-playwright"),
      winLocal("ms-playwright"),
    ],
  },
  {
    id: "puppeteer",
    label: "Puppeteer browsers",
    tool: "Puppeteer",
    hint: "browsers are downloaded again on the next test run",
    candidates: [
      homePath(".cache", "puppeteer"),
      homePath("Library", "Caches", "puppeteer"),
      winLocal("puppeteer"),
    ],
  },
  {
    id: "node-gyp",
    label: "node-gyp headers",
    tool: "node-gyp",
    hint: "headers are downloaded again on the next native build",
    candidates: [
      homePath("Library", "Caches", "node-gyp"),
      homePath(".cache", "node-gyp"),
      winLocal("node-gyp", "Cache"),
    ],
  },
  {
    id: "electron",
    label: "Electron download cache",
    tool: "Electron",
    hint: "Electron binaries are downloaded again on the next build",
    candidates: [homePath("Library", "Caches", "electron"), winLocal("electron", "Cache")],
  },
  {
    id: "deno",
    label: "Deno cache",
    tool: "Deno",
    hint: "dependencies are fetched again on the next run",
    candidates: [
      homePath(".cache", "deno"),
      homePath("Library", "Caches", "deno"),
      winLocal("deno"),
    ],
  },
  {
    id: "maven",
    label: "Maven repository",
    tool: "Maven",
    hint: "may hold locally installed artifacts; review before clearing",
    risk: "review",
    candidates: [homePath(".m2", "repository")],
  },
  {
    id: "nuget",
    label: "NuGet packages",
    tool: "NuGet",
    hint: "may hold locally packed artifacts; review before clearing",
    risk: "review",
    candidates: [homePath(".nuget", "packages")],
  },
  {
    id: "windows-temp",
    label: "Windows temp files",
    tool: "Windows",
    hint: "temporary files recreated by apps; some may be in use",
    risk: "review",
    candidates: [winLocal("Temp")],
  },
];

/**
 * Asks a tool for its cache path. It runs in the user home, not the daemon's working directory:
 * project config there (`.npmrc`, `uv.toml`, `pnpm-workspace.yaml`) can point the "cache" at a
 * folder inside a repository, which a cleanup would then empty.
 */
export async function commandPath(command: { bin: string; args: string[]; child?: string }): Promise<string | null> {
  const binaries = IS_WINDOWS
    ? [command.bin, `${command.bin}.cmd`, `${command.bin}.exe`]
    : [command.bin];
  for (const bin of binaries) {
    const result = await run(bin, command.args, { cwd: homedir(), timeoutMs: 5_000 });
    if (!result.ok) continue;
    const line = result.stdout
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .find((entry) => entry.length > 0);
    if (!line) continue;
    const resolved = expandHome(line);
    const target = command.child ? join(resolved, command.child) : resolved;
    if (await exists(target)) return target;
  }
  return null;
}

async function firstCacheDirectory(candidates: readonly string[]): Promise<string | null> {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const info = await safeStat(candidate);
    if (info?.isDirectory()) return realpathOr(candidate);
  }
  return null;
}

const MAX_DYNAMIC_CACHES = 12;
const USER_CACHE_PRIORITY =
  /(safari|chrome|chromium|firefox|electron|slack|discord|spotify|steam|xcode|photos|mail|docker|com\.apple|ms-playwright|puppeteer)/i;

/**
 * App caches that no package manager owns. PureMac's approach: enumerate the platform cache root
 * instead of hardcoding an app list, but keep these review-only because some apps keep live state
 * inside a folder named "Caches". Known app caches are measured first.
 */
async function dynamicUserCaches(
  covered: readonly string[],
  warnings: string[],
): Promise<Artifact[]> {
  const roots: Array<{ path: string; label: string }> = [];
  if (process.platform === "darwin") {
    roots.push({ path: homePath("Library", "Caches"), label: "app cache" });
    roots.push({ path: homePath("Library", "HTTPStorages"), label: "HTTP storage" });
  } else if (process.platform !== "win32") {
    roots.push({ path: XDG_CACHE_HOME || homePath(".cache"), label: "app cache" });
  }

  const candidates: Array<{ path: string; label: string; parent: string }> = [];
  const seen = new Set<string>();
  const add = (path: string, label: string, parent: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    if (covered.some((root) => isInside(path, root) || isInside(root, path))) return;
    candidates.push({ path, label, parent });
  };

  for (const root of roots) {
    const info = await safeStat(root.path);
    if (!info?.isDirectory()) continue;
    let entries;
    try {
      entries = await readdir(root.path, { withFileTypes: true });
    } catch (error) {
      warnings.push(`Could not read ${root.path}: ${errorMessage(error)}`);
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      if (!entry.isDirectory()) continue;
      add(join(root.path, entry.name), root.label, root.path);
    }
  }

  // Sandboxed apps keep caches inside their containers rather than ~/Library/Caches.
  if (process.platform === "darwin") {
    const containerRoots = [homePath("Library", "Containers"), homePath("Library", "Group Containers")];
    for (const root of containerRoots) {
      let containers;
      try {
        containers = await readdir(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const container of containers) {
        if (!container.isDirectory() || container.isSymbolicLink()) continue;
        const cachePath = root.endsWith("Group Containers")
          ? join(root, container.name, "Library", "Caches")
          : join(root, container.name, "Data", "Library", "Caches");
        const info = await safeStat(cachePath);
        if (!info?.isDirectory()) continue;
        add(cachePath, "sandbox cache", root);
      }
    }
  }

  candidates.sort((left, right) => {
    const priority = Number(USER_CACHE_PRIORITY.test(right.path)) - Number(USER_CACHE_PRIORITY.test(left.path));
    return priority !== 0 ? priority : left.path.localeCompare(right.path);
  });

  const artifacts: Artifact[] = [];
  for (const candidate of candidates.slice(0, MAX_DYNAMIC_CACHES)) {
    let info;
    try {
      info = await lstat(candidate.path);
    } catch {
      continue;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) continue;
    if (await hasSymlinkBelow(homedir(), candidate.path)) continue;
    artifacts.push({
      id: `cache:${candidate.path}`,
      kind: "cache",
      title: basename(candidate.path),
      detail: `${candidate.label} · review before clearing`,
      path: candidate.path,
      bytes: 0,
      bytesKnown: false,
      updatedAt: isoFrom(info.mtimeMs),
      facts: [
        fact("Last changed", formatWhen(info.mtimeMs, Date.now()), "muted"),
        fact("Kind", candidate.label, "muted"),
      ],
      risk: "review",
      selected: false,
      meta: { cacheId: "user-cache", parent: candidate.parent },
    });
  }

  if (candidates.length > MAX_DYNAMIC_CACHES) {
    warnings.push(
      `User cache scan was limited to ${MAX_DYNAMIC_CACHES} app caches; the largest known apps are measured first.`,
    );
  }
  return artifacts;
}

/** Measures the caches of the package managers and build tools that are actually installed. */
export async function collectCaches(now: number, warnings: string[]): Promise<Artifact[]> {
  const deadline = Date.now() + 22_000;
  const resolved = await mapLimit(CACHE_DEFINITIONS, 2, async (definition) => {
    if (Date.now() > deadline) {
      warnings.push("Cache scan stopped at its time budget; run it again to measure the rest.");
      return null;
    }
    const fromCommand = definition.command ? await commandPath(definition.command) : null;
    const path = fromCommand ?? (await firstCacheDirectory(definition.candidates));
    if (!path) return null;
    if (!isInside(path, homedir())) {
      warnings.push(`${definition.label} is outside the user home and was skipped: ${path}`);
      return null;
    }
    if (await hasSymlinkBelow(homedir(), path)) {
      warnings.push(`${definition.label} is behind a symbolic link and was skipped: ${path}`);
      return null;
    }
    const info = await safeStat(path);
    return {
      definition,
      path,
      bytes: 0,
      updatedAt: info ? isoFrom(info.mtimeMs) : null,
      mtimeMs: info?.mtimeMs ?? null,
    };
  });

  const artifacts: Artifact[] = [];
  for (const entry of resolved) {
    if (!entry) continue;
    const facts: ArtifactFact[] = [];
    if (entry.mtimeMs !== null) facts.push(fact("Last changed", formatWhen(entry.mtimeMs, now), "muted"));
    facts.push(fact("Re-download", entry.definition.hint, "muted"));
    if (entry.definition.risk === "review") {
      facts.push(fact("Caution", "may hold local artifacts", "warning"));
    }
    if (entry.definition.sharedWithProjects) {
      facts.push(fact("Shared", "linked into node_modules; frees less than its size", "warning"));
    }
    artifacts.push({
      id: `cache:${entry.path}`,
      kind: "cache",
      title: entry.definition.label,
      detail: `${entry.definition.tool} · ${entry.definition.risk === "review" ? "review before clearing" : "safe to rebuild"}`,
      path: entry.path,
      bytes: entry.bytes,
      bytesKnown: false,
      updatedAt: entry.updatedAt,
      facts,
      risk: entry.definition.risk ?? "safe",
      // Deep scans measure caches but leave the choice to the user.
      selected: false,
      meta: {
        cacheId: entry.definition.id,
        ...(entry.definition.sharedWithProjects ? { sharedWithProjects: "1" } : {}),
      },
    });
  }
  const covered = artifacts
    .map((item) => item.path)
    .filter((path): path is string => typeof path === "string");
  artifacts.push(...(await dynamicUserCaches(covered, warnings)));
  return artifacts;
}

interface LargeFileScan {
  artifacts: Artifact[];
  roots: string[];
  truncated: boolean;
  warnings: string[];
}

const LARGE_FILE_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  ".cache",
  "Library",
  "Caches",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  ".svelte-kit",
  "target",
  "DerivedData",
  ".venv",
  "venv",
  "__pycache__",
  "Pods",
  "vendor",
  ".gradle",
  ".cargo",
  ".rustup",
  "Applications",
  "System",
  "Volumes",
  "private",
  ".Trash",
]);

const LARGE_FILE_ENTRY_CAP = 150_000;
const LARGE_FILE_TIME_MS = 15_000;
const LARGE_FILE_RESULT_CAP = 200;

/**
 * Walks only the configured roots, skips build and dependency folders, and keeps the largest
 * files. The walk is capped by entries, time and result count so a careless root cannot hang the
 * daemon.
 */
export async function collectLargeFiles(
  roots: readonly string[],
  thresholdBytes: number,
  now: number,
): Promise<LargeFileScan> {
  const visited: string[] = [];
  const warnings: string[] = [];
  const found: Array<{ path: string; size: number; mtimeMs: number }> = [];
  let entries = 0;
  let truncated = false;
  const seenRoots = new Set<string>();
  const globalDeadline = Date.now() + 22_000;

  for (const rawRoot of roots) {
    if (Date.now() > globalDeadline) {
      truncated = true;
      break;
    }
    const root = expandHome(rawRoot);
    if (seenRoots.has(root)) continue;
    seenRoots.add(root);
    const info = await safeStat(root);
    if (!info) continue;
    visited.push(root);
    if (info.isFile()) {
      if (info.size >= thresholdBytes) {
        found.push({ path: root, size: info.size, mtimeMs: info.mtimeMs });
      }
      continue;
    }
    if (!info.isDirectory()) continue;

    const startedAt = Date.now();
    const stack: string[] = [root];
    while (stack.length > 0) {
      if (
        entries >= LARGE_FILE_ENTRY_CAP ||
        Date.now() - startedAt > LARGE_FILE_TIME_MS ||
        Date.now() > globalDeadline
      ) {
        truncated = true;
        break;
      }
      const directory = stack.pop()!;
      let handle;
      try {
        handle = await opendir(directory);
      } catch (error) {
        warnings.push(`Could not read ${directory}: ${errorMessage(error)}`);
        continue;
      }
      for await (const entry of handle) {
        entries += 1;
        if (entries >= LARGE_FILE_ENTRY_CAP) {
          truncated = true;
          break;
        }
        const child = join(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (entry.name.startsWith(".") || LARGE_FILE_SKIP_DIRS.has(entry.name)) continue;
          stack.push(child);
          continue;
        }
        if (!entry.isFile()) continue;
        let fileInfo;
        try {
          fileInfo = await lstat(child);
        } catch {
          continue;
        }
        if (!fileInfo.isFile() || fileInfo.size < thresholdBytes) continue;
        found.push({ path: child, size: fileInfo.size, mtimeMs: fileInfo.mtimeMs });
        if (found.length > LARGE_FILE_RESULT_CAP * 4) {
          found.sort((left, right) => right.size - left.size);
          found.length = LARGE_FILE_RESULT_CAP;
        }
      }
    }
  }

  found.sort((left, right) => right.size - left.size);
  const top = found.slice(0, LARGE_FILE_RESULT_CAP);
  const artifacts = top.map<Artifact>((file) => {
    const extension = file.path.includes(".") ? file.path.slice(file.path.lastIndexOf(".") + 1) : "";
    const facts: ArtifactFact[] = [modifiedFact(file.mtimeMs, now)];
    if (extension.length > 0 && extension.length <= 8) {
      facts.push(fact("Type", extension.toUpperCase(), "muted"));
    }
    facts.push(fact("Folder", dirname(file.path), "muted"));
    return {
      id: `large-file:${file.path}`,
      kind: "large-file",
      title: basename(file.path),
      detail: file.path,
      path: file.path,
      bytes: file.size,
      bytesKnown: true,
      updatedAt: isoFrom(file.mtimeMs),
      facts,
      risk: "destructive",
      selected: false,
      meta: {},
    };
  });
  return { artifacts, roots: visited, truncated, warnings };
}

interface PluginConfigEntry {
  path?: unknown;
}

/**
 * Compares what is on disk with what `config.json` still registers. A managed install lives at
 * `plugins/<id>/<uuid>/…`; a plugin installed from a local folder points outside that tree and
 * keeps no managed copy, so its `plugin-data` and `plugin-settings` must survive.
 */
async function collectDetachedPlugins(
  home: string,
  config: Record<string, unknown>,
): Promise<Artifact[]> {
  const artifacts: Artifact[] = [];
  const registered = config.plugins as Record<string, PluginConfigEntry> | undefined;
  if (!registered || typeof registered !== "object") return artifacts;
  const now = Date.now();
  const activeIds = new Set(Object.keys(registered));
  const activePaths: string[] = [];
  for (const entry of Object.values(registered)) {
    if (typeof entry?.path === "string" && entry.path.length > 0) {
      activePaths.push(await realpathOr(expandHome(entry.path)));
    }
  }

  const pluginsDir = join(home, "plugins");
  const installIds = await subdirectories(pluginsDir);
  for (const idDir of installIds) {
    const id = basename(idDir);
    const installs = await subdirectories(idDir);
    const active = activePaths.some((path) => isInside(path, idDir));

    if (!activeIds.has(id) || !active) {
      const bytes = await dirSize(idDir);
      const info = await safeStat(idDir);
      artifacts.push({
        id: `plugin:${idDir}`,
        kind: "plugin",
        title: id,
        detail: activeIds.has(id)
          ? "plugin is now loaded from a local folder; managed copy is unused"
          : "plugin is no longer installed; managed copy is unused",
        path: idDir,
        bytes,
        bytesKnown: true,
        updatedAt: info ? isoFrom(info.mtimeMs) : null,
        facts: [
          ...(info ? [modifiedFact(info.mtimeMs, now)] : []),
          fact("Managed copy", "unused", "warning"),
        ],
        risk: "review",
        selected: false,
        meta: { pluginId: id },
      });
      continue;
    }

    // A failed or interrupted update can leave an older uuid beside the live one.
    const live = installs.find((install) => activePaths.some((path) => isInside(path, install)));
    if (live) {
      const stale = installs.filter((install) => install !== live);
      const staleChecks = await mapLimit(stale, MAX_CONCURRENCY, async (install) => ({
        install,
        bytes: await dirSize(install),
      }));
      for (const { install, bytes } of staleChecks) {
        const info = await safeStat(install);
        artifacts.push({
          id: `plugin:${install}`,
          kind: "plugin",
          title: `${id}/${basename(install)}`,
          detail: "superseded managed install · the current revision lives in another folder",
          path: install,
          bytes,
          bytesKnown: true,
          updatedAt: info ? isoFrom(info.mtimeMs) : null,
          facts: [
            ...(info ? [modifiedFact(info.mtimeMs, now)] : []),
            fact("Managed copy", "superseded", "warning"),
          ],
          risk: "review",
          selected: false,
          meta: { pluginId: id },
        });
      }
    }
  }

  for (const store of ["plugin-data", "plugin-settings"]) {
    const storeDir = join(home, store);
    for (const idDir of await subdirectories(storeDir)) {
      const id = basename(idDir);
      if (activeIds.has(id)) continue;
      if (await exists(join(pluginsDir, id))) continue;
      const bytes = await dirSize(idDir);
      const info = await safeStat(idDir);
      artifacts.push({
        id: `${store}:${idDir}`,
        kind: "plugin-data",
        title: `${store}/${id}`,
        detail: "data for a plugin that is no longer installed · keep it if you plan to reinstall",
        path: idDir,
        bytes,
        bytesKnown: true,
        updatedAt: info ? isoFrom(info.mtimeMs) : null,
        facts: [
          ...(info ? [modifiedFact(info.mtimeMs, now)] : []),
          fact("Plugin", "not installed", "warning"),
        ],
        risk: "review",
        selected: false,
        meta: { pluginId: id },
      });
    }
  }

  return artifacts;
}

function formatAgeShort(deltaMs: number): string {
  const hours = Math.floor(deltaMs / 3_600_000);
  if (hours < 24) return `${hours} h old`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day old" : `${days} days old`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sortByBytesDesc(items: Artifact[]): Artifact[] {
  return [...items].sort((left, right) => {
    if (right.bytes !== left.bytes) return right.bytes - left.bytes;
    return left.title.localeCompare(right.title);
  });
}

function group(
  id: string,
  category: CleanupGroup["category"],
  icon: string,
  title: string,
  description: string,
  defaultSelected: boolean,
  items: Artifact[],
): CleanupGroup | null {
  if (items.length === 0) return null;
  const sorted = sortByBytesDesc(items);
  return {
    id,
    category,
    icon,
    title,
    description,
    defaultSelected,
    bytes: sorted.reduce((sum, item) => sum + item.bytes, 0),
    items: sorted,
  };
}

export function buildCacheGroup(items: Artifact[]): CleanupGroup | null {
  return group(
    "caches",
    "caches",
    "Database",
    "Developer caches",
    "Package-manager and build caches found on this machine. Each tool downloads or rebuilds them on demand. Selected only when you ask.",
    false,
    items,
  );
}

export function buildLargeFilesGroup(items: Artifact[], thresholdBytes: number): CleanupGroup | null {
  return group(
    "large-files",
    "large-files",
    "FileWarning",
    "Large files",
    `Individual files of at least ${formatBytes(thresholdBytes)} under the configured roots. User data: review every path before removing.`,
    false,
    items,
  );
}

/** Measures sizes for a short id batch, updating the shared plan artifacts in place. */
export async function measureArtifacts(
  artifacts: ReadonlyMap<string, Artifact>,
  ids: readonly string[],
  timeoutMs = 10_000,
): Promise<Array<{ id: string; bytes: number; bytesKnown: boolean; message: string | null }>> {
  const deadline = Date.now() + 20_000;
  return mapLimit(ids, 4, async (id) => {
    const item = artifacts.get(id);
    if (!item || !item.path) {
      return { id, bytes: item?.bytes ?? 0, bytesKnown: item?.bytesKnown ?? false, message: "No path to measure" };
    }
    if (Date.now() > deadline) {
      return { id, bytes: item.bytes, bytesKnown: item.bytesKnown, message: "Size measurement timed out" };
    }
    const limit = item.kind === "cache" ? 12_000 : 8_000;
    const measured = await measureDirectory(item.path, Math.min(timeoutMs, limit));
    item.bytes = measured.bytes;
    item.bytesKnown = measured.complete;
    return {
      id,
      bytes: measured.bytes,
      bytesKnown: measured.complete,
      message: measured.complete ? null : "Size measurement was incomplete",
    };
  });
}

/**
 * Reads the machine, not the database: a worktree counts as orphaned only when neither an active
 * workspace nor a live agent points at it, so an in-flight operation is never proposed for removal.
 * This is the fast half of a scan: worktree sizes are measured later by `measureArtifacts`.
 */
export async function performScan(
  paseo: CleanerPaseo | null,
  options: ScanOptions = DEFAULT_SCAN_OPTIONS,
): Promise<ScanResult> {
  const startedAt = Date.now();
  const now = startedAt;
  const home = paseoHome();
  const warnings: string[] = [];
  const config = await readConfig(home);

  const root = await worktreesRoot(home, config);
  const rootExists = await exists(root);
  if (!rootExists) {
    warnings.push(`Worktrees root does not exist: ${root}`);
  }

  const referenced = await collectReferencedDirectories(paseo);
  if (referenced.warning) warnings.push(referenced.warning);

  const workspaceEntries: WorkspaceLike[] = [];
  if (paseo) {
    try {
      const result = await paseo.workspaces.list({ includeBackground: true });
      workspaceEntries.push(...(result.entries as unknown as WorkspaceLike[]));
    } catch {
      // Already reported by collectReferencedDirectories.
    }
  }

  const extraRepos = [
    ...new Set(
      workspaceEntries
        .map((workspace) => workspace.projectRootPath)
        .filter((path): path is string => typeof path === "string" && path.length > 0)
        .map(expandHome),
    ),
  ];

  const worktreeBudget: ScanBudget = { deadline: now + 14_000, timedOut: false };
  const branchBudget: ScanBudget = { deadline: Date.now() + 8_000, timedOut: false };

  const [worktrees, brokenWorkspaces, junk, repos, detachedPlugins] = await Promise.all([
    rootExists
      ? collectOrphanWorktrees(
          root,
          referenced.directories,
          now,
          options.worktreeGraceMs,
          referenced.complete,
          worktreeBudget,
        )
      : Promise.resolve([] as Artifact[]),
    collectBrokenWorkspaces(paseo),
    collectJunk(home, now, options.logAgeMs, options.backupAgeMs),
    collectReposFromWorktrees(rootExists ? root : join(home, "worktrees"), extraRepos, branchBudget),
    options.scanPluginLeftovers ? collectDetachedPlugins(home, config) : Promise.resolve([] as Artifact[]),
  ]);

  const branches = await collectBranches(repos, branchBudget);
  if (repos.length > 30) {
    warnings.push(`Branch scan was limited to 30 of ${repos.length} projects.`);
  }
  if (worktreeBudget.timedOut) {
    warnings.push("Worktree scan hit its time budget; rescan to see the rest.");
  }
  if (branchBudget.timedOut) {
    warnings.push("Branch scan hit its time budget; rescan to see the rest.");
  }

  const visible = (items: Artifact[]) =>
    items.filter((item) => !isExcluded(item.path ?? item.meta.repo ?? null, options.excludedPaths));

  const groups = [
    group(
      "worktrees",
      "paseo",
      "FolderX",
      "Orphaned worktrees",
      "Folders under the Paseo worktrees root that no active workspace or agent references. Sizes are measured by a deep scan.",
      true,
      visible(worktrees),
    ),
    group(
      "plugins",
      "paseo",
      "Blocks",
      "Detached plugin leftovers",
      "Managed plugin copies, plugin data and settings that Paseo no longer loads. Safe to keep if you plan to reinstall the plugin.",
      false,
      visible(detachedPlugins),
    ),
    group(
      "workspaces",
      "paseo",
      "LayoutPanelLeft",
      "Broken workspaces",
      "Workspaces whose directory no longer exists. Archiving them only clears the sidebar entry; nothing on disk is touched.",
      true,
      visible(brokenWorkspaces),
    ),
    group(
      "branches",
      "paseo",
      "GitBranch",
      "Leftover branches",
      "Local branches whose upstream was deleted and that are already merged into the baseline. They are git refs, not files: deleting one tidies the repo but frees almost no disk space.",
      false,
      visible(branches),
    ),
    group(
      "junk",
      "paseo",
      "FileClock",
      "Logs & leftovers",
      "Rotated daemon logs, old config backups and abandoned plugin install staging. The newest config backup is always kept.",
      true,
      visible(junk),
    ),
  ].filter((entry): entry is CleanupGroup => entry !== null);

  const allItems = groups.flatMap((entry) => entry.items);
  const totalBytes = allItems.reduce((sum, item) => sum + item.bytes, 0);
  const selectedBytes = allItems.filter((item) => item.selected).reduce((sum, item) => sum + item.bytes, 0);
  const summary = {
    safeBytes: allItems.filter((item) => item.risk === "safe").reduce((sum, item) => sum + item.bytes, 0),
    reviewBytes: allItems.filter((item) => item.risk === "review").reduce((sum, item) => sum + item.bytes, 0),
    destructiveBytes: allItems
      .filter((item) => item.risk === "destructive")
      .reduce((sum, item) => sum + item.bytes, 0),
    count: allItems.length,
  };

  return {
    home,
    worktreesRoot: rootExists ? root : null,
    scannedAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    mode: "quick",
    includeLargeFiles: false,
    sizesMeasured: false,
    scannedRoots: [],
    partial:
      !referenced.complete ||
      worktreeBudget.timedOut ||
      branchBudget.timedOut ||
      repos.length > 30,
    totalBytes,
    selectedBytes,
    summary,
    groups,
    warnings,
  };
}
