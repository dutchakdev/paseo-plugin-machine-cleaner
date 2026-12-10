import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Artifact } from "../shared/cleanup";
import { fact, formatAgeShort, isoFrom, modifiedFact } from "./facts";
import { dirSize, exists, expandHome, isInside, mapLimit, MAX_CONCURRENCY, realpathOr, safeStat, subdirectories } from "./fs";

/** Names that rotate on their own; deleting them loses only older diagnostics. */
const ROTATED_LOG = /^\d{8}-\d{4}-\d{2}-daemon\.log$/;

/** A staging folder modified this recently may belong to an install that is still running. */
const STAGING_GRACE_MS = 15 * 60 * 1000;

export async function collectJunk(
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

interface PluginConfigEntry {
  path?: unknown;
}

/**
 * Compares what is on disk with what `config.json` still registers. A managed install lives at
 * `plugins/<id>/<uuid>/…`; a plugin installed from a local folder points outside that tree and
 * keeps no managed copy, so its `plugin-data` and `plugin-settings` must survive.
 */
export async function collectDetachedPlugins(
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
