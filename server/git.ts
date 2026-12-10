import { dirname, join } from "node:path";
import type { Artifact } from "../shared/cleanup";
import { exists, run } from "./fs";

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
