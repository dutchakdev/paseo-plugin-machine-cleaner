import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { CleanerSettings } from "../shared/settings";
import { expandHome } from "./fs";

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

export function paseoHome(): string {
  const fromEnv = process.env.PASEO_HOME?.trim();
  return fromEnv ? resolve(fromEnv) : join(homedir(), ".paseo");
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
