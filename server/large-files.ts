import { lstat, opendir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Artifact, ArtifactFact } from "../shared/cleanup";
import { fact, isoFrom, modifiedFact } from "./facts";
import { errorMessage, expandHome, isInside, safeStat } from "./fs";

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
  excludedPaths: readonly string[] = [],
): Promise<LargeFileScan> {
  const visited: string[] = [];
  const warnings: string[] = [];
  const found: Array<{ path: string; size: number; mtimeMs: number }> = [];
  let entries = 0;
  let truncated = false;
  const seenRoots = new Set<string>();
  const globalDeadline = Date.now() + 22_000;

  const excluded = (path: string) => excludedPaths.some((parent) => isInside(path, parent));

  for (const rawRoot of roots) {
    if (Date.now() > globalDeadline) {
      truncated = true;
      break;
    }
    const root = expandHome(rawRoot);
    if (excluded(root) || seenRoots.has(root)) continue;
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
        if (excluded(child) || entry.isSymbolicLink()) continue;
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
