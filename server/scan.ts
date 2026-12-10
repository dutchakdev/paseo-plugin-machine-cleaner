import { join } from "node:path";
import type { Artifact, CleanupGroup, ScanResult } from "../shared/cleanup";
import { formatBytes } from "../shared/format";
import { exists, expandHome, isExcluded, mapLimit, measureDirectory } from "./fs";
import { collectDetachedPlugins, collectJunk } from "./home";
import { type CleanerPaseo, DEFAULT_SCAN_OPTIONS, paseoHome, readConfig, type ScanOptions, worktreesRoot } from "./options";
import { collectBranches, collectBrokenWorkspaces, collectOrphanWorktrees, collectReferencedDirectories, collectReposFromWorktrees, type ScanBudget, type WorkspaceLike } from "./projects";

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
