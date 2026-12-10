import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Scoped to the host: thresholds describe the machine being cleaned, not the app that happens to
 * be open. Any client on the host sees the same values.
 */
export const cleanerSettingsSchema = z.object({
  /** Rotated daemon logs older than this are offered for removal. */
  logDays: z.number().int().min(1).max(90).default(3),
  /** `config.json.bak*` copies older than this are offered for removal. */
  backupDays: z.number().int().min(1).max(365).default(7),
  /** Worktrees touched more recently than this are left alone even when unreferenced. */
  worktreeGraceMinutes: z.number().int().min(0).max(1440).default(15),
  /** Read `plugins/` and compare it with the registered plugin list. */
  scanPluginLeftovers: z.boolean().default(true),
  /** Deep scans measure package-manager and build caches. */
  scanCaches: z.boolean().default(true),
  /** Deep scans look for individual files at least this large. */
  largeFileThresholdMB: z.number().int().min(50).max(102_400).default(500),
  /** Comma- or newline-separated roots for the large-file walk. `~` is expanded. */
  largeFileRoots: z.string().default("~/Downloads, ~/Desktop"),
  /** Comma- or newline-separated paths that no scan or cleanup may touch. */
  excludedPaths: z.string().default(""),
});

export const cleanerSettings = defineSettings({
  id: "cleaner",
  scope: "host",
  version: 1,
  schema: cleanerSettingsSchema,
});

export type CleanerSettings = z.output<typeof cleanerSettingsSchema>;
export const DEFAULT_CLEANER_SETTINGS: CleanerSettings = cleanerSettingsSchema.parse({});
