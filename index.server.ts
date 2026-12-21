import { statfs } from "node:fs/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { Artifact, CleanupGroup } from "./shared/cleanup";
import { cleanArtifact } from "./server/clean";
import { collectCaches } from "./server/caches";
import { diskUsageFromStats, isExcluded } from "./server/fs";
import { collectLargeFiles } from "./server/large-files";
import { paseoHome, readConfig, type ScanOptions, scanOptionsFromSettings, worktreesRoot } from "./server/options";
import { buildCacheGroup, buildLargeFilesGroup, measureArtifacts, performScan } from "./server/scan";
import { cachesRpc, cleanItemRpc, diskUsageRpc, largeFilesRpc, measureRpc, scanRpc } from "./shared/cleanup";
import { cleanerSettings } from "./shared/settings";

const PLAN_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_PLANS = 20;

interface Plan {
  createdAt: number;
  artifacts: Map<string, Artifact>;
  home: string;
  root: string;
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(cleanerSettings);
  const plans = new Map<string, Plan>();

  const readScanOptions = async (): Promise<ScanOptions> => {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error("Host settings are unavailable. Try again when settings are ready.");
    return scanOptionsFromSettings(state.values);
  };

  const prunePlans = () => {
    const now = Date.now();
    for (const [token, plan] of plans) {
      if (now - plan.createdAt > PLAN_TTL_MS) plans.delete(token);
    }
    while (plans.size > MAX_PLANS) {
      const oldest = [...plans.entries()].sort((left, right) => left[1].createdAt - right[1].createdAt)[0];
      if (!oldest) break;
      plans.delete(oldest[0]);
    }
  };

  const ensurePlan = async (token: string): Promise<Plan> => {
    prunePlans();
    const existing = plans.get(token);
    if (existing) return existing;
    const home = paseoHome();
    const config = await readConfig(home);
    const root = (await worktreesRoot(home, config)) || home;
    const plan: Plan = { createdAt: Date.now(), artifacts: new Map(), home, root };
    plans.set(token, plan);
    return plan;
  };

  const getLivePlan = (token: string): Plan | null => {
    const plan = plans.get(token);
    if (!plan) return null;
    if (Date.now() - plan.createdAt > PLAN_TTL_MS) {
      plans.delete(token);
      return null;
    }
    return plan;
  };

  const addGroups = (plan: Plan, groups: readonly CleanupGroup[]) => {
    for (const group of groups) {
      for (const item of group.items) plan.artifacts.set(item.id, item);
    }
  };

  server.handle(diskUsageRpc, async () => {
    const stats = await statfs(paseoHome()).catch(() => null);
    return stats ? diskUsageFromStats(stats) : null;
  });

  server.handle(scanRpc, async (input, { paseo }) => {
    const options = await readScanOptions();
    const result = await performScan(paseo, options);
    const plan = await ensurePlan(input.token);
    plan.artifacts.clear();
    addGroups(plan, result.groups);
    console.log(
      `[machine-cleaner] scan token=${input.token} duration=${result.durationMs}ms groups=${result.groups.length} items=${result.groups.reduce((sum, group) => sum + group.items.length, 0)} partial=${result.partial}`,
    );
    return result;
  });

  server.handle(cachesRpc, async (input) => {
    const options = await readScanOptions();
    if (!options.scanCaches) {
      return {
        scannedAt: new Date().toISOString(),
        durationMs: 0,
        group: null,
        warnings: ["Cache scanning is disabled in Settings."],
      };
    }
    const startedAt = Date.now();
    const warnings: string[] = [];
    const items = (await collectCaches(startedAt, warnings)).filter(
      (item) => !isExcluded(item.path, options.excludedPaths),
    );
    const group = buildCacheGroup(items);
    const plan = await ensurePlan(input.token);
    if (group) addGroups(plan, [group]);
    console.log(
      `[machine-cleaner] caches token=${input.token} duration=${Date.now() - startedAt}ms items=${group?.items.length ?? 0} warnings=${warnings.length}`,
    );
    return {
      scannedAt: new Date(startedAt).toISOString(),
      durationMs: Date.now() - startedAt,
      group,
      warnings,
    };
  });

  server.handle(largeFilesRpc, async (input) => {
    const options = await readScanOptions();
    const startedAt = Date.now();
    const result = await collectLargeFiles(
      options.largeFileRoots,
      options.largeFileThresholdBytes,
      startedAt,
      options.excludedPaths,
    );
    const group = buildLargeFilesGroup(
      result.artifacts,
      options.largeFileThresholdBytes,
    );
    const plan = await ensurePlan(input.token);
    if (group) addGroups(plan, [group]);
    console.log(
      `[machine-cleaner] largefiles token=${input.token} duration=${Date.now() - startedAt}ms items=${group?.items.length ?? 0} roots=${result.roots.length} truncated=${result.truncated}`,
    );
    const warnings: string[] = [...result.warnings];
    if (result.truncated) {
      warnings.push(
        "The large-file walk hit its entry or time limit; only the largest files found so far are listed.",
      );
    }
    if (result.roots.length === 0) {
      warnings.push("No large-file scan root exists; set one in Settings → Plugins → Machine Cleaner.");
    }
    return {
      scannedAt: new Date(startedAt).toISOString(),
      durationMs: Date.now() - startedAt,
      group,
      warnings,
      roots: result.roots,
      truncated: result.truncated,
    };
  });

  server.handle(measureRpc, async (input) => {
    const plan = getLivePlan(input.token);
    if (!plan) {
      return { items: input.ids.map((id) => ({ id, bytes: 0, bytesKnown: false, message: "Scan expired; rescan." })) };
    }
    const items = await measureArtifacts(plan.artifacts, input.ids, 12_000);
    console.log(
      `[machine-cleaner] measure token=${input.token} ids=${input.ids.length} known=${items.filter((item) => item.bytesKnown).length}`,
    );
    return { items };
  });

  server.handle(cleanItemRpc, async (input, { paseo }) => {
    const plan = getLivePlan(input.token);
    if (!plan) {
      return { id: input.id, ok: false, bytes: 0, trashed: false, message: "Scan expired; rescan before cleaning." };
    }
    const item = plan.artifacts.get(input.id);
    if (!item) {
      return { id: input.id, ok: false, bytes: 0, trashed: false, message: "Not found in this scan; rescan." };
    }
    const result = await cleanArtifact(
      item,
      paseo,
      readScanOptions,
      plan.root,
      plan.home,
      input.expectedRisk,
    );
    if (result.ok) plan.artifacts.delete(input.id);
    console.log(
      `[machine-cleaner] cleanitem id=${input.id} ok=${result.ok} bytes=${result.bytes} trashed=${result.trashed}`,
    );
    return result;
  });

  return () => {
    plans.clear();
  };
}
