import { readdir } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Artifact, ArtifactFact } from "../shared/cleanup";
import { formatWhen } from "../shared/format";
import { fact, firstTimestamp, isoFrom, modifiedFact, truncate } from "./facts";
import { dirSize, errorMessage, exists, expandHome, mapLimit, MAX_CONCURRENCY, realpathOr, run, safeStat, subdirectories } from "./fs";
import { inspectWorktree, worktreeRisk } from "./git";
import type { CleanerPaseo } from "./options";

export interface WorkspaceLike {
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

export async function collectReferencedDirectories(paseo: CleanerPaseo | null): Promise<ReferencedDirectories> {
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

export interface ScanBudget {
  deadline: number;
  timedOut: boolean;
}

export async function collectOrphanWorktrees(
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

export async function collectBrokenWorkspaces(paseo: CleanerPaseo | null): Promise<Artifact[]> {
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

export async function collectReposFromWorktrees(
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

export async function collectBranches(repos: readonly string[], budget: ScanBudget): Promise<Artifact[]> {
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
