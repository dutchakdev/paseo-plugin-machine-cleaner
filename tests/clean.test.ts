import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Artifact } from "../shared/cleanup";
import { cleanArtifact } from "../server/clean";
import { isRebuildableIgnored } from "../server/git";
import { collectLargeFiles } from "../server/large-files";
import { type CleanerPaseo, DEFAULT_SCAN_OPTIONS, type ScanOptions } from "../server/options";
import { collectBrokenWorkspaces, missingVolumeReason } from "../server/projects";
import { performScan } from "../server/scan";

const ENV_KEYS = [
  "PASEO_HOME",
  "HOME",
  "USERPROFILE",
  "XDG_DATA_HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

const paseo: CleanerPaseo = {
  workspaces: {
    list: async () => ({ entries: [] }),
    ref: () => ({ archive: async () => ({ error: null }) }),
  },
  agents: { list: async () => ({ entries: [] }) },
};

const options: ScanOptions = {
  ...DEFAULT_SCAN_OPTIONS,
  worktreeGraceMs: 0,
  scanPluginLeftovers: false,
  excludedPaths: [],
};

let base = "";
let home = "";
let root = "";
let repo = "";
let worktreeCount = 0;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

/** Adds a worktree under `<root>/<owner>/<slug>`, as Paseo lays them out. */
async function addWorktree(...args: string[]): Promise<string> {
  worktreeCount += 1;
  const owner = join(root, `owner${worktreeCount}`);
  await mkdir(owner, { recursive: true });
  const path = join(owner, "slug");
  git(repo, "worktree", "add", "-q", ...args, path);
  return path;
}

/** Ages a folder past the grace window: a millisecond-fresh mtime can sit after the scan clock. */
async function age(path: string): Promise<void> {
  const past = new Date(Date.now() - 60_000);
  await utimes(path, past, past);
}

async function scanFor(path: string): Promise<Artifact> {
  await age(path);
  const result = await performScan(paseo, options);
  const item = result.groups.flatMap((group) => group.items).find((entry) => entry.path === path);
  if (!item) throw new Error(`Scan did not report ${path}`);
  return item;
}

function clean(item: Artifact, expectedRisk: Artifact["risk"] = item.risk, scanOptions = options) {
  return cleanArtifact(item, paseo, async () => scanOptions, root, home, expectedRisk);
}

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  base = await realpath(await mkdtemp(join(tmpdir(), "cleaner-clean-")));
  const gitConfig = join(base, "gitconfig");
  await writeFile(gitConfig, "");
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Cleaner Test",
    GIT_AUTHOR_EMAIL: "cleaner@example.invalid",
    GIT_COMMITTER_NAME: "Cleaner Test",
    GIT_COMMITTER_EMAIL: "cleaner@example.invalid",
  });
});

afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(base, { recursive: true, force: true });
});

beforeEach(async () => {
  const run = await mkdtemp(join(base, "run-"));
  home = join(run, "paseo");
  root = join(home, "worktrees");
  repo = join(run, "repo");
  await mkdir(root, { recursive: true });
  await mkdir(repo);
  process.env.PASEO_HOME = home;
  // Never let a test touch the real home: large files go to `$HOME`'s Trash. Windows reads the
  // home from USERPROFILE, not HOME.
  const userHome = join(run, "home");
  await mkdir(userHome);
  process.env.HOME = userHome;
  process.env.USERPROFILE = userHome;
  process.env.XDG_DATA_HOME = join(userHome, ".local", "share");
  git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, ".gitignore"), ".env\nnode_modules/\n");
  await writeFile(join(repo, "README.md"), "demo\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
});

describe("isRebuildableIgnored", () => {
  it("treats build output and dependency folders as rebuildable", () => {
    expect(isRebuildableIgnored("node_modules/")).toBe(true);
    expect(isRebuildableIgnored("packages/web/.next/")).toBe(true);
    expect(isRebuildableIgnored("debug.log")).toBe(true);
    expect(isRebuildableIgnored("tsconfig.tsbuildinfo")).toBe(true);
  });

  it("keeps local config and secrets visible", () => {
    expect(isRebuildableIgnored(".env")).toBe(false);
    expect(isRebuildableIgnored("apps/api/.env.local")).toBe(false);
    expect(isRebuildableIgnored("notes/")).toBe(false);
  });
});

describe("worktree cleanup", () => {
  it("keeps a worktree when an agent starts using a subdirectory after scanning", async () => {
    const path = await addWorktree("-b", "active");
    const item = await scanFor(path);
    const active = { ...paseo, agents: { list: async () => ({ entries: [{ agent: { cwd: join(path, "src") } }] }) } };
    const result = await cleanArtifact(item, active, async () => options, root, home, item.risk);
    expect(result.ok).toBe(false);
    expect(existsSync(path)).toBe(true);
  });

  it("reads exclusions when the queued item starts", async () => {
    const path = await addWorktree("-b", "protected");
    const item = await scanFor(path);
    let current = options;
    const pending = cleanArtifact(item, paseo, async () => current, root, home, item.risk);
    current = { ...options, excludedPaths: [path] };
    expect(await pending).toMatchObject({ ok: false, message: "Path is excluded in Settings." });
    expect(existsSync(path)).toBe(true);
  });

  it("removes a clean worktree on a branch and keeps the branch", async () => {
    const path = await addWorktree("-b", "feature");
    const item = await scanFor(path);
    expect(item.risk).toBe("review");
    expect(item.selected).toBe(true);

    const result = await clean(item);
    expect(result).toMatchObject({ ok: true, message: null });
    expect(existsSync(path)).toBe(false);
    expect(git(repo, "branch", "--list", "feature")).toContain("feature");
  });

  it("marks commits on a detached HEAD as destructive and keeps them unless confirmed", async () => {
    const path = await addWorktree("--detach");
    git(path, "commit", "-q", "--allow-empty", "-m", "work nobody else has");
    const item = await scanFor(path);
    expect(item.risk).toBe("destructive");
    expect(item.selected).toBe(false);
    expect(item.meta.unreachableCommits).toBe("1");
    expect(item.facts.some((entry) => entry.label === "Detached")).toBe(true);

    const refused = await clean(item, "review");
    expect(refused.ok).toBe(false);
    expect(existsSync(path)).toBe(true);
  });

  it("removes a detached worktree whose commit a branch still reaches", async () => {
    const path = await addWorktree("--detach");
    const item = await scanFor(path);
    expect(item.risk).toBe("review");
    expect(item.meta.unreachableCommits).toBe("0");
    expect(item.selected).toBe(true);
    expect((await clean(item)).ok).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it("shows ignored local files and does not pre-select the worktree", async () => {
    const path = await addWorktree("-b", "with-env");
    await writeFile(join(path, ".env"), "TOKEN=local-only\n");
    const item = await scanFor(path);
    expect(item.risk).toBe("review");
    expect(item.selected).toBe(false);
    expect(item.meta.ignoredFiles).toBe("1");
    expect(item.facts.find((entry) => entry.label === "Ignored")?.value).toContain(".env");
  });

  it("ignores rebuildable ignored folders when pre-selecting", async () => {
    const path = await addWorktree("-b", "with-deps");
    await mkdir(join(path, "node_modules", "left-pad"), { recursive: true });
    await writeFile(join(path, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
    const item = await scanFor(path);
    expect(item.meta.ignoredFiles).toBe("0");
    expect(item.selected).toBe(true);
  });

  it("refuses a dirty worktree that was confirmed as review", async () => {
    const path = await addWorktree("-b", "dirty");
    await writeFile(join(path, "draft.txt"), "unsaved\n");
    const item = await scanFor(path);
    expect(item.risk).toBe("destructive");

    const refused = await clean(item, "review");
    expect(refused.ok).toBe(false);
    expect(existsSync(join(path, "draft.txt"))).toBe(true);
  });

  it("removes a dirty worktree only after a destructive confirmation", async () => {
    const path = await addWorktree("-b", "dirty-confirmed");
    await writeFile(join(path, "draft.txt"), "unsaved\n");
    const item = await scanFor(path);
    expect((await clean(item, "destructive")).ok).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it("skips a worktree that became dirty after the scan", async () => {
    const path = await addWorktree("-b", "late-change");
    const item = await scanFor(path);
    expect(item.risk).toBe("review");
    await writeFile(join(path, "late.txt"), "written after the scan\n");

    const result = await clean(item);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("State changed");
    expect(existsSync(join(path, "late.txt"))).toBe(true);
  });

  it("refuses a locked worktree", async () => {
    const path = await addWorktree("-b", "locked");
    git(repo, "worktree", "lock", path);
    const item = await scanFor(path);
    expect(item.selected).toBe(false);
    expect((await clean(item)).ok).toBe(false);
    expect(existsSync(path)).toBe(true);
  });

  it("refuses an excluded worktree", async () => {
    const path = await addWorktree("-b", "excluded");
    const item = await scanFor(path);
    const result = await clean(item, item.risk, { ...options, excludedPaths: [path] });
    expect(result.ok).toBe(false);
    expect(existsSync(path)).toBe(true);
  });

  it("refuses a leftover folder whose contents changed since the scan", async () => {
    const owner = join(root, "leftover");
    await mkdir(owner);
    await age(owner);
    const result = await performScan(paseo, options);
    const item = result.groups.flatMap((group) => group.items).find((entry) => entry.path === owner);
    expect(item?.kind).toBe("directory");
    await writeFile(join(owner, "arrived-later.txt"), "data\n");

    const outcome = await clean(item!);
    expect(outcome.ok).toBe(false);
    expect(existsSync(join(owner, "arrived-later.txt"))).toBe(true);
  });
});

describe("cleanup queue", () => {
  it("runs concurrent requests one after another instead of refusing the second", async () => {
    const first = await addWorktree("-b", "queue-one");
    const second = await addWorktree("-b", "queue-two");
    const [one, two] = await Promise.all([scanFor(first), scanFor(second)]);
    const results = await Promise.all([clean(one), clean(two)]);
    expect(results.map((entry) => entry.ok)).toEqual([true, true]);
    expect(existsSync(first) || existsSync(second)).toBe(false);
  });

  it("reports an item that is already gone as done, with nothing freed", async () => {
    const path = await addWorktree("-b", "gone");
    const item = await scanFor(path);
    git(repo, "worktree", "remove", path);

    const result = await clean(item);
    expect(result).toMatchObject({ ok: true, bytes: 0, message: null });
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(path);
  });
});

describe("workspace cleanup", () => {
  it.each(["restored", "relocated", "missing"])("rechecks a %s workspace before archiving", async (state) => {
    const path = join(home, "workspace");
    const workspace = { id: "project", workspaceDirectory: path };
    let archived = false;
    const sdk = { ...paseo, workspaces: {
      list: async () => ({ entries: [workspace] }),
      ref: () => ({ archive: async () => { archived = true; return { error: null }; } }),
    } };
    const [item] = await collectBrokenWorkspaces(sdk);
    if (state === "restored") await mkdir(path);
    if (state === "relocated") workspace.workspaceDirectory = join(home, "elsewhere");
    const result = await cleanArtifact(item!, sdk, async () => options, root, home, item!.risk);
    expect(result.ok).toBe(state === "missing");
    expect(archived).toBe(state === "missing");
  });
});

describe("missingVolumeReason", () => {
  it("treats a folder with a living parent as deleted", async () => {
    expect(await missingVolumeReason(join(base, "deleted-project"))).toBeNull();
  });

  it("flags a folder whose parent is gone too", async () => {
    expect(await missingVolumeReason(join(base, "no-such-drive", "project"))).toContain("parent");
  });

  it.skipIf(process.platform === "win32")("flags a folder at a mount point", async () => {
    const mountParent = process.platform === "darwin" ? "/Volumes" : "/mnt";
    const expected = existsSync(mountParent) ? "mounted" : "parent";
    expect(await missingVolumeReason(join(mountParent, "no-such-drive"))).toContain(expected);
    expect(await missingVolumeReason("/run/media/demo/USB")).not.toBeNull();
  });
});

describe("large-file cleanup", () => {
  it("skips excluded subtrees before ranking large files", async () => {
    const excluded = join(home, "private");
    await mkdir(excluded);
    for (let i = 0; i < 200; i++) await writeFile(join(excluded, String(i)), "larger");
    const visible = join(home, "visible");
    await writeFile(visible, "x");
    const result = await collectLargeFiles([home, excluded], 1, Date.now(), [excluded]);
    expect(result.artifacts.map((item) => item.path)).toEqual([visible]);
  });

  it.skipIf(process.platform === "win32")("moves a file inside a configured root to the Trash and refuses one outside", async () => {
    const downloads = join(base, `downloads-${Date.now()}`);
    await mkdir(downloads);
    await writeFile(join(downloads, "movie.bin"), "x".repeat(64));
    const outside = join(base, `outside-${Date.now()}.bin`);
    await writeFile(outside, "x".repeat(64));
    const scanOptions = { ...options, largeFileRoots: [downloads] };

    const scan = await collectLargeFiles([downloads], 1, Date.now());
    const inside = scan.artifacts.find((entry) => entry.path === join(downloads, "movie.bin"));
    expect(inside?.risk).toBe("destructive");
    const result = await clean(inside!, "destructive", scanOptions);
    expect(result).toMatchObject({ ok: true, trashed: true });
    expect(existsSync(join(downloads, "movie.bin"))).toBe(false);
    const trashed =
      process.platform === "darwin"
        ? join(process.env.HOME!, ".Trash", "movie.bin")
        : join(process.env.XDG_DATA_HOME!, "Trash", "files", "movie.bin");
    expect(existsSync(trashed)).toBe(true);

    const forged: Artifact = { ...inside!, id: `large-file:${outside}`, path: outside };
    expect((await clean(forged, "destructive", scanOptions)).ok).toBe(false);
    expect(existsSync(outside)).toBe(true);
  });
});

describe("cache cleanup", () => {
  function cacheItem(path: string): Artifact {
    return {
      id: `cache:${path}`,
      kind: "cache",
      title: "demo cache",
      detail: "",
      path,
      bytes: 0,
      bytesKnown: false,
      updatedAt: null,
      facts: [],
      risk: "safe",
      selected: false,
      meta: { cacheId: "demo" },
    };
  }

  it("empties a cache but keeps the folder", async () => {
    const userHome = await mkdtemp(join(base, "home-"));
    process.env.HOME = userHome;
    process.env.USERPROFILE = userHome;
    const cache = join(userHome, ".cache", "demo");
    await mkdir(join(cache, "nested"), { recursive: true });
    await writeFile(join(cache, "nested", "blob"), "cached\n");

    expect((await clean(cacheItem(cache))).ok).toBe(true);
    expect(existsSync(cache)).toBe(true);
    expect(await readdir(cache)).toEqual([]);
  });

  it("refuses a cache reached through a symbolic link", async () => {
    const userHome = await mkdtemp(join(base, "home-"));
    process.env.HOME = userHome;
    process.env.USERPROFILE = userHome;
    const elsewhere = await mkdtemp(join(base, "elsewhere-"));
    await writeFile(join(elsewhere, "keep.txt"), "not a cache\n");
    await mkdir(join(userHome, ".cache"));
    await symlink(elsewhere, join(userHome, ".cache", "demo"));

    expect((await clean(cacheItem(join(userHome, ".cache", "demo")))).ok).toBe(false);
    expect(existsSync(join(elsewhere, "keep.txt"))).toBe(true);
  });
});
