import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, win32 } from "node:path";
import type { Artifact, ArtifactFact } from "../shared/cleanup";
import { formatWhen } from "../shared/format";
import { fact, isoFrom } from "./facts";
import { errorMessage, exists, expandHome, hasSymlinkBelow, isInside, mapLimit, realpathOr, run, safeStat } from "./fs";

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

const LOCAL_APP_DATA = process.env.LOCALAPPDATA;

const XDG_CACHE_HOME = process.env.XDG_CACHE_HOME;

const homePath = (...segments: string[]) => join(homedir(), ...segments);

const winLocal = (...segments: string[]) =>
  LOCAL_APP_DATA ? join(LOCAL_APP_DATA, ...segments) : "";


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
  const probes = [{ bin: command.bin, args: command.args }];
  if (process.platform === "win32") {
    // Node cannot execute batch shims directly. Only pass simple, fixed cache lookup
    // arguments to cmd.exe, which interprets metacharacters even with execFile.
    const root = process.env.SystemRoot ?? "C:\\Windows";
    const simpleWords = [command.bin, ...command.args].every((word) => /^[\w-]+$/.test(word));
    if (simpleWords && /^[a-z]:[\\/]/i.test(root)) {
      const cmd = win32.join(root, "System32", "cmd.exe");
      for (const ext of [".cmd", ".bat"]) {
        probes.push({ bin: cmd, args: ["/d", "/c", command.bin + ext, ...command.args] });
      }
    }
    probes.push({ bin: `${command.bin}.exe`, args: command.args });
  }
  for (const { bin, args } of probes) {
    const result = await run(bin, args, { cwd: homedir(), timeoutMs: 5_000 });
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
