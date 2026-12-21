import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** One decision-relevant fact about an artifact, rendered as a short chip in the list. */
export const ArtifactFactSchema = z.object({
  label: z.string(),
  value: z.string(),
  tone: z.enum(["default", "muted", "success", "warning", "danger"]).default("default"),
});
export type ArtifactFact = z.infer<typeof ArtifactFactSchema>;

/** A single thing the cleaner can remove. `id` is opaque and stable across a scan/clean pair. */
export const ArtifactSchema = z.object({
  id: z.string(),
  kind: z.enum([
    "worktree",
    "workspace",
    "branch",
    "log",
    "backup",
    "staging",
    "plugin",
    "plugin-data",
    "directory",
    "cache",
    "large-file",
  ]),
  /** Short display name: a directory slug, branch name, or file name. */
  title: z.string(),
  /** One line of context: repo, branch, age, warnings. */
  detail: z.string(),
  path: z.string().nullable(),
  bytes: z.number(),
  /** False when a quick scan skipped the size measurement for this item. */
  bytesKnown: z.boolean().default(true),
  /** The most decision-relevant time (file mtime or last commit), ISO 8601, or null. */
  updatedAt: z.string().nullable(),
  /** Ordered facts: last change, last commit, unmerged work, path, version. */
  facts: z.array(ArtifactFactSchema).default([]),
  /** `safe` = no user data, `review` = may need a look, `destructive` = data can be lost. */
  risk: z.enum(["safe", "review", "destructive"]),
  selected: z.boolean(),
  meta: z.record(z.string(), z.string()),
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const CleanupGroupSchema = z.object({
  id: z.string(),
  /** Which findings filter this group belongs to. */
  category: z.enum(["paseo", "caches", "large-files"]).default("paseo"),
  /** Lucide icon name; the client draws it in the group header. */
  icon: z.string(),
  title: z.string(),
  description: z.string(),
  defaultSelected: z.boolean(),
  bytes: z.number(),
  items: z.array(ArtifactSchema),
});
export type CleanupGroup = z.infer<typeof CleanupGroupSchema>;

export const ScanResultSchema = z.object({
  home: z.string(),
  worktreesRoot: z.string().nullable(),
  scannedAt: z.string(),
  durationMs: z.number(),
  mode: z.enum(["quick", "deep"]),
  includeLargeFiles: z.boolean(),
  /** False on a quick scan: worktree sizes are filled in by a later measurement pass. */
  sizesMeasured: z.boolean(),
  /** Roots the large-file walk visited; empty until the large-file part runs. */
  scannedRoots: z.array(z.string()),
  /** True when at least one check failed or was truncated. */
  partial: z.boolean(),
  totalBytes: z.number(),
  selectedBytes: z.number(),
  summary: z.object({
    safeBytes: z.number(),
    reviewBytes: z.number(),
    destructiveBytes: z.number(),
    count: z.number(),
  }),
  groups: z.array(CleanupGroupSchema),
  warnings: z.array(z.string()),
});
export type ScanResult = z.infer<typeof ScanResultSchema>;

/** One independently timed scan part: caches or large files. */
export const ScanPartSchema = z.object({
  scannedAt: z.string(),
  durationMs: z.number(),
  group: CleanupGroupSchema.nullable(),
  warnings: z.array(z.string()),
});
export type ScanPart = z.infer<typeof ScanPartSchema>;

export const LargeFilesPartSchema = ScanPartSchema.extend({
  roots: z.array(z.string()),
  truncated: z.boolean(),
});
export type LargeFilesPart = z.infer<typeof LargeFilesPartSchema>;

export const MeasureResultSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      bytes: z.number(),
      bytesKnown: z.boolean(),
      message: z.string().nullable(),
    }),
  ),
});
export type MeasureResult = z.infer<typeof MeasureResultSchema>;

export const CleanItemResultSchema = z.object({
  id: z.string(),
  ok: z.boolean(),
  bytes: z.number(),
  /** True when the item went to the Trash; its bytes are freed only once the Trash is emptied. */
  trashed: z.boolean().default(false),
  message: z.string().nullable(),
});
export type CleanItemResult = z.infer<typeof CleanItemResultSchema>;

const tokenSchema = z.string().min(1).max(128);

const DiskUsageSchema = z.object({
  totalBytes: z.number().positive(),
  usedBytes: z.number().nonnegative(),
  availableBytes: z.number().nonnegative(),
});
export type DiskUsage = z.infer<typeof DiskUsageSchema>;

export const diskUsageRpc = defineRpc({
  name: "cleanup.disk",
  input: z.object({}),
  output: DiskUsageSchema.nullable(),
});

export const scanRpc = defineRpc({
  name: "cleanup.scan",
  input: z.object({ token: tokenSchema }),
  output: ScanResultSchema,
});

export const cachesRpc = defineRpc({
  name: "cleanup.caches",
  input: z.object({ token: tokenSchema }),
  output: ScanPartSchema,
});

export const largeFilesRpc = defineRpc({
  name: "cleanup.largefiles",
  input: z.object({ token: tokenSchema }),
  output: LargeFilesPartSchema,
});

export const measureRpc = defineRpc({
  name: "cleanup.measure",
  input: z.object({
    token: tokenSchema,
    ids: z.array(z.string()).min(1).max(16),
  }),
  output: MeasureResultSchema,
});

export const cleanItemRpc = defineRpc({
  name: "cleanup.cleanitem",
  input: z.object({
    token: tokenSchema,
    id: z.string(),
    /** Risk the client saw when it confirmed the item. A changed risk skips the item. */
    expectedRisk: z.enum(["safe", "review", "destructive"]),
  }),
  output: CleanItemResultSchema,
});
