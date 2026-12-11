import { lstat, readdir, rm, rmdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Artifact, CleanItemResult } from "../shared/cleanup";
import { expandHome, hasSymlinkBelow, isExcluded, isInside, realpathOr, run } from "./fs";
import { inspectWorktree, worktreeRisk } from "./git";
import type { CleanerPaseo, ScanOptions } from "./options";
import { collectReferencedDirectories, isReferenced, missingVolumeReason, workspaceDirectory, type WorkspaceLike } from "./projects";
import { moveToTrash } from "./trash";

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

interface RemovalOutcome {
  bytes: number;
  message: string | null;
  /** True when the item went to the Trash: its space comes back only when the Trash is emptied. */
  trashed?: boolean;
}

/**
 * Drops the hash directory that held a worktree once it is empty, so the worktrees root does not
 * accumulate empty folders. Never recurses: any file left in it keeps the folder.
 */
async function pruneEmptyOwner(path: string, root: string): Promise<void> {
  const owner = dirname(path);
  if (!isInside(owner, root) || owner === root) return;
  try {
    await rmdir(owner);
  } catch {
    // Not empty or already gone; either way there is nothing to do.
  }
}

async function removeWorktree(item: Artifact, root: string, home: string): Promise<RemovalOutcome> {
  const path = item.path;
  if (!path) return { bytes: 0, message: "Missing path" };
  if (!isInside(path, root) && !isInside(path, home)) {
    return { bytes: 0, message: `Refusing to delete outside Paseo directories: ${path}` };
  }

  const repo = item.meta.repo || null;
  let message: string | null = null;

  if (repo) {
    if (item.meta.locked === "1") {
      return { bytes: 0, message: "Worktree is locked; unlock it before deleting." };
    }
    if (item.meta.statusOk !== "1") {
      return {
        bytes: 0,
        message: "Git status could not be read; open this worktree and check it manually before deleting.",
      };
    }
    // `--force` only for a worktree the user confirmed as destructive. Otherwise Git's own check
    // stays armed and refuses a worktree that gained changes after the fresh inspection.
    const force = item.risk === "destructive";
    const removed = await run(
      "git",
      ["-C", repo, "worktree", "remove", ...(force ? ["--force"] : []), path],
      { timeoutMs: 120_000 },
    );
    if (!removed.ok) {
      // Never fall back to rm here: a refused git removal means the worktree may hold changes.
      return {
        bytes: 0,
        message: removed.stderr.trim() || "git worktree remove refused; nothing was deleted.",
      };
    }
  } else if (await exists(path)) {
    // Not a git worktree: there is no git state to protect, so remove the orphan directory.
    await rm(path, { recursive: true, force: true, maxRetries: 3 });
  }

  if (repo) {
    await run("git", ["-C", repo, "worktree", "prune"], { timeoutMs: 30_000 });
  }

  if (await exists(path)) {
    return { bytes: 0, message: "Directory still exists after removal" };
  }
  await pruneEmptyOwner(path, root);
  return { bytes: item.bytes, message };
}

async function removePath(item: Artifact, home: string): Promise<RemovalOutcome> {
  const path = item.path;
  if (!path) return { bytes: 0, message: "Missing path" };
  if (!isInside(path, home)) {
    return { bytes: 0, message: `Refusing to delete outside Paseo home: ${path}` };
  }
  await rm(path, { recursive: true, force: true, maxRetries: 3 });
  if (await exists(path)) {
    return { bytes: 0, message: "Path still exists after removal" };
  }
  return { bytes: item.bytes, message: null };
}

/** Deletes the hash folder left behind in the worktrees root. */
async function removeEmptyOwner(item: Artifact, root: string, home: string): Promise<RemovalOutcome> {
  const path = item.path;
  if (!path) return { bytes: 0, message: "Missing path" };
  if (!isInside(path, root) && !isInside(path, home)) {
    return { bytes: 0, message: `Refusing to delete outside Paseo directories: ${path}` };
  }
  const entries = await readdir(path).catch(() => null);
  if (entries === null) return { bytes: 0, message: "Folder disappeared; nothing to delete." };
  if (
    item.meta.entryCount !== undefined &&
    String(entries.length) !== item.meta.entryCount
  ) {
    return { bytes: 0, message: "Folder changed since the scan; rescan before deleting it." };
  }
  await rm(path, { recursive: true, force: true, maxRetries: 3 });
  if (await exists(path)) {
    return { bytes: 0, message: "Path still exists after removal" };
  }
  return { bytes: item.bytes, message: null };
}

async function removeBranch(item: Artifact): Promise<RemovalOutcome> {
  const repo = item.meta.repo;
  const branch = item.meta.branch;
  if (!repo || !branch) return { bytes: 0, message: "Missing repository or branch name" };
  // `-d`, not `-D`: git refuses to drop a branch that is not merged, which is our safety net.
  const result = await run("git", ["-C", repo, "branch", "-d", "--", branch], { timeoutMs: 30_000 });
  if (!result.ok) {
    return { bytes: 0, message: result.stderr.trim() || "git branch -d refused" };
  }
  return { bytes: 0, message: null };
}

/** Empties a cache directory but keeps the directory itself, which tools expect to exist. */
async function removeCache(item: Artifact): Promise<RemovalOutcome> {
  const path = item.path;
  if (!path) return { bytes: 0, message: "Missing path" };
  const real = await realpathOr(path);
  const userHome = homedir();
  if (!isInside(real, userHome) || real === userHome) {
    return { bytes: 0, message: `Refusing to empty a cache outside the user home: ${path}` };
  }
  if (await hasSymlinkBelow(userHome, path)) {
    return { bytes: 0, message: `Refusing to empty a cache behind a symbolic link: ${path}` };
  }
  const relative = real.slice(userHome.length).split(/[\\/]/).filter(Boolean);
  if (relative.length < 2) {
    return { bytes: 0, message: `Refusing to empty ${real}: too close to the home directory root` };
  }
  const entries = await readdir(real);
  const batch = 32;
  for (let index = 0; index < entries.length; index += batch) {
    await Promise.all(
      entries
        .slice(index, index + batch)
        .map((entry) => rm(join(real, entry), { recursive: true, force: true })),
    );
  }
  return { bytes: item.bytes, message: null };
}

async function resolvedLargeRoots(options: ScanOptions): Promise<string[]> {
  return Promise.all(options.largeFileRoots.map(async (root) => realpathOr(expandHome(root))));
}

async function removeLargeFile(item: Artifact, options: ScanOptions): Promise<RemovalOutcome> {
  const path = item.path;
  if (!path) return { bytes: 0, message: "Missing path" };
  const roots = await resolvedLargeRoots(options);
  const real = await realpathOr(path);
  if (!roots.some((root) => isInside(real, root))) {
    return { bytes: 0, message: `Refusing to delete a file outside the configured roots: ${path}` };
  }
  const info = await lstat(real);
  if (!info.isFile()) return { bytes: 0, message: "Not a regular file; nothing was deleted." };
  // Large files are user data: they go to the Trash so a wrong pick can be put back.
  const trashed = await moveToTrash(real);
  if (!trashed.ok) return { bytes: 0, message: trashed.message ?? "Could not move the file to the Trash." };
  return { bytes: item.bytes, message: null, trashed: true };
}

async function archiveWorkspace(item: Artifact, paseo: CleanerPaseo | null): Promise<RemovalOutcome> {
  const workspaceId = item.meta.workspaceId;
  if (!paseo) return { bytes: 0, message: "Paseo SDK is unavailable" };
  if (!workspaceId) return { bytes: 0, message: "Missing workspace id" };
  const { entries } = await paseo.workspaces.list({ includeBackground: true });
  const current = (entries as WorkspaceLike[]).find((entry) => entry.id === workspaceId);
  if (!item.path || !current || workspaceDirectory(current) !== item.path) {
    return { bytes: 0, message: "Workspace changed since the scan; rescan before archiving." };
  }
  try {
    await stat(item.path);
    return { bytes: 0, message: "Workspace directory is available again." };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if ((await missingVolumeReason(item.path) ? "review" : "safe") !== item.risk) {
    return { bytes: 0, message: "Workspace drive status changed; rescan before archiving." };
  }
  const result = await paseo.workspaces.ref(workspaceId).archive();
  if (result.error) return { bytes: 0, message: result.error };
  return { bytes: 0, message: null };
}

/** Kinds whose `path` is the thing removed. A workspace's path is already missing by design. */
const ON_DISK_KINDS: ReadonlySet<Artifact["kind"]> = new Set([
  "worktree",
  "directory",
  "log",
  "backup",
  "staging",
  "plugin",
  "plugin-data",
  "cache",
  "large-file",
]);

async function existsNoFollow(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** Serializes removals on this host. A second client waits its turn instead of failing. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Cleans one item from the plan. The plan is short-lived; before acting, the Git state is read
 * again so a worktree that became dirty, locked or unreadable is skipped even if the plan said it
 * was clean. `expectedRisk` is what the client confirmed. Calls run one at a time, in order.
 */
export function cleanArtifact(
  item: Artifact,
  paseo: CleanerPaseo | null,
  readOptions: () => Promise<ScanOptions>,
  root: string,
  home: string,
  expectedRisk: Artifact["risk"],
): Promise<CleanItemResult> {
  const next = queue.then(() => cleanArtifactNow(item, paseo, readOptions, root, home, expectedRisk));
  queue = next.catch(() => undefined);
  return next;
}

async function cleanArtifactNow(
  item: Artifact,
  paseo: CleanerPaseo | null,
  readOptions: () => Promise<ScanOptions>,
  root: string,
  home: string,
  expectedRisk: Artifact["risk"],
): Promise<CleanItemResult> {
  try {
    const options = await readOptions();
    if (ON_DISK_KINDS.has(item.kind) && item.path && !(await existsNoFollow(item.path))) {
      // Another client or the user removed it after the scan: nothing to do, and nothing freed.
      if (item.kind === "worktree" && item.meta.repo) {
        await run("git", ["-C", item.meta.repo, "worktree", "prune"], { timeoutMs: 30_000 });
      }
      return { id: item.id, ok: true, bytes: 0, trashed: false, message: null };
    }
    if (isExcluded(item.path ?? item.meta.repo ?? null, options.excludedPaths)) {
      return { id: item.id, ok: false, bytes: 0, trashed: false, message: "Path is excluded in Settings." };
    }
    if (expectedRisk !== item.risk) {
      return {
        id: item.id,
        ok: false,
        bytes: 0,
        trashed: false,
        message: `State changed: risk was ${expectedRisk}, now ${item.risk}. Rescan and confirm again.`,
      };
    }

    if (item.kind === "worktree" && item.path && item.meta.isGit === "1" && !item.meta.repo) {
      return {
        id: item.id,
        ok: false,
        bytes: 0,
        trashed: false,
        message: "This folder is a git worktree but its repository could not be read; refusing to delete it.",
      };
    }

    if (item.kind === "worktree" && item.path && item.meta.repo) {
      const fresh = await inspectWorktree(item.path, 5_000, Date.now() + 10_000);
      const freshRisk = worktreeRisk(fresh);
      if (!fresh.statusOk) {
        return {
          id: item.id,
          ok: false,
          bytes: 0,
          trashed: false,
          message: "Git status could not be read; check this worktree manually before deleting.",
        };
      }
      if (fresh.locked) {
        return { id: item.id, ok: false, bytes: 0, trashed: false, message: "Worktree is locked; unlock it first." };
      }
      if (freshRisk !== expectedRisk) {
        return {
          id: item.id,
          ok: false,
          bytes: 0,
          trashed: false,
          message: `State changed: risk was ${expectedRisk}, now ${freshRisk}. Rescan and confirm again.`,
        };
      }
      item.meta.statusOk = "1";
      item.meta.locked = "0";
      item.meta.dirtyFiles = String(fresh.dirtyFiles);
      item.meta.stagedFiles = String(fresh.stagedFiles);
      item.meta.modifiedFiles = String(fresh.modifiedFiles);
      item.meta.untrackedFiles = String(fresh.untrackedFiles);
      item.meta.commitsAhead = String(fresh.commitsAhead);
      item.meta.unreachableCommits = String(fresh.unreachableCommits);
      item.meta.ignoredFiles = String(fresh.ignoredFiles);
    }

    if ((item.kind === "worktree" || item.kind === "directory") && item.path) {
      const references = await collectReferencedDirectories(paseo);
      if (!references.complete || isReferenced(await realpathOr(item.path), references.directories)) {
        return { id: item.id, ok: false, bytes: 0, trashed: false,
          message: references.warning ?? "An active workspace or agent references this folder." };
      }
    }

    let outcome: RemovalOutcome;
    switch (item.kind) {
      case "worktree":
        outcome = await removeWorktree(item, root, home);
        break;
      case "workspace":
        outcome = await archiveWorkspace(item, paseo);
        break;
      case "branch":
        outcome = await removeBranch(item);
        break;
      case "directory":
        outcome = await removeEmptyOwner(item, root, home);
        break;
      case "cache":
        outcome = await removeCache(item);
        break;
      case "large-file":
        outcome = await removeLargeFile(item, options);
        break;
      default:
        outcome = await removePath(item, home);
        break;
    }
    const ok = outcome.message === null;
    return {
      id: item.id,
      ok,
      bytes: ok ? outcome.bytes : 0,
      trashed: ok && outcome.trashed === true,
      message: outcome.message,
    };
  } catch (error) {
    return {
      id: item.id,
      ok: false,
      bytes: 0,
      trashed: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
