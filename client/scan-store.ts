import type {
  Artifact,
  CleanItemResult,
  CleanupGroup,
  LargeFilesPart,
  MeasureResult,
  ScanPart,
  ScanResult,
} from "../shared/cleanup";

export type ScanMode = "quick" | "deep";
export type Busy = "quick" | "deep" | "clean" | null;
export type Phase = "quick" | "filesAndCaches" | "caches" | "large" | "measure" | "clean";

export interface Progress {
  current: number;
  total: number;
  label: string;
}

export interface CleanRun {
  freedBytes: number;
  /** Bytes moved to the Trash: they come back only when the Trash is emptied. */
  trashedBytes: number;
  results: CleanItemResult[];
}

export interface RpcSet {
  scan(input: { token: string }): Promise<ScanResult>;
  caches(input: { token: string }): Promise<ScanPart>;
  largeFiles(input: { token: string }): Promise<LargeFilesPart>;
  measure(input: { token: string; ids: string[] }): Promise<MeasureResult>;
  cleanItem(input: {
    token: string;
    id: string;
    expectedRisk: Artifact["risk"];
  }): Promise<CleanItemResult>;
}

export interface StoreSnapshot {
  scan: ScanResult | null;
  selected: Set<string>;
  busy: Busy;
  phase: Phase | null;
  progress: Progress | null;
  error: string | null;
  failures: string[];
  lastRun: CleanRun | null;
  lastTitles: Record<string, string>;
  token: string;
  updatedAt: string | null;
  /** True when the last scan was loaded from the in-memory session, not started now. */
  restored: boolean;
}

const listeners = new Set<() => void>();
let rpc: RpcSet | null = null;
let currentToken = newToken();
let currentHost: string | null = null;

let snapshot: StoreSnapshot = {
  scan: null,
  selected: new Set(),
  busy: null,
  phase: null,
  progress: null,
  error: null,
  failures: [],
  lastRun: null,
  lastTitles: {},
  token: currentToken,
  updatedAt: null,
  restored: false,
};

function emit() {
  for (const listener of listeners) listener();
}

function set(patch: Partial<StoreSnapshot>) {
  snapshot = { ...snapshot, ...patch };
  emit();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getSnapshot(): StoreSnapshot {
  return snapshot;
}

export function configure(next: RpcSet) {
  rpc = next;
}

/** Keeps the module cache per host; switching hosts starts with a clean slate. */
export function ensureHost(hostId: string) {
  if (currentHost === hostId) return;
  currentHost = hostId;
  currentToken = newToken();
  snapshot = {
    scan: null,
    selected: new Set(),
    busy: null,
    phase: null,
    progress: null,
    error: null,
    failures: [],
    lastRun: null,
    lastTitles: {},
    token: currentToken,
    updatedAt: null,
    restored: false,
  };
  emit();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function newToken(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Carries the user's picks across a scan update. Items that were already listed keep the state the
 * user gave them; items that just arrived start with their default.
 */
export function mergeSelection(
  selected: ReadonlySet<string>,
  before: ScanResult | null,
  after: ScanResult,
): Set<string> {
  const known = new Set(before ? itemsOf(before).map((item) => item.id) : []);
  const next = new Set<string>();
  for (const item of itemsOf(after)) {
    if (known.has(item.id) ? selected.has(item.id) : item.selected) next.add(item.id);
  }
  return next;
}

export function defaultSelection(scan: ScanResult): Set<string> {
  const selected = new Set<string>();
  for (const group of scan.groups) {
    for (const item of group.items) {
      if (item.selected) selected.add(item.id);
    }
  }
  return selected;
}

function sumBytes(items: readonly Artifact[]): number {
  return items.reduce((sum, item) => sum + (item.bytesKnown ? item.bytes : 0), 0);
}

function summarize(scan: ScanResult, groups: CleanupGroup[], changes: Partial<ScanResult> = {}): ScanResult {
  const allItems = groups.flatMap((group) => group.items);
  return {
    ...scan,
    ...changes,
    groups,
    totalBytes: sumBytes(allItems),
    selectedBytes: sumBytes(allItems.filter((item) => item.selected)),
    summary: {
      safeBytes: sumBytes(allItems.filter((item) => item.risk === "safe")),
      reviewBytes: sumBytes(allItems.filter((item) => item.risk === "review")),
      destructiveBytes: sumBytes(allItems.filter((item) => item.risk === "destructive")),
      count: allItems.length,
    },
  };
}

function mergeGroups(
  base: ScanResult,
  groups: readonly (CleanupGroup | null)[],
  changes: Partial<ScanResult> = {},
): ScanResult {
  const merged = new Map(base.groups.map((group) => [group.id, group]));
  for (const group of groups) {
    if (group) merged.set(group.id, group);
  }
  return summarize(base, [...merged.values()], changes);
}

function applySizes(scan: ScanResult, sizes: readonly { id: string; bytes: number; bytesKnown: boolean }[]): ScanResult {
  if (sizes.length === 0) return scan;
  const byId = new Map(sizes.map((entry) => [entry.id, entry]));
  let changed = false;
  const groups = scan.groups.map((group) => ({
    ...group,
    items: group.items.map((item) => {
      const size = byId.get(item.id);
      if (!size || (size.bytesKnown === item.bytesKnown && size.bytes === item.bytes)) return item;
      changed = true;
      return { ...item, bytes: size.bytes, bytesKnown: size.bytesKnown };
    }),
  }));
  return changed ? summarize(scan, groups) : scan;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}

function itemsOf(scan: ScanResult): Artifact[] {
  return scan.groups.flatMap((group) => group.items);
}

export function toggleItem(id: string) {
  const selected = new Set(snapshot.selected);
  if (selected.has(id)) selected.delete(id);
  else selected.add(id);
  set({ selected });
}

export function toggleGroup(group: CleanupGroup) {
  const selected = new Set(snapshot.selected);
  const ids = group.items.map((item) => item.id);
  const allSelected = ids.every((id) => selected.has(id));
  for (const id of ids) {
    if (allSelected) selected.delete(id);
    else selected.add(id);
  }
  set({ selected });
}

export function selectCategory(ids: readonly string[], selected: boolean) {
  const next = new Set(snapshot.selected);
  for (const id of ids) {
    if (selected) next.add(id);
    else next.delete(id);
  }
  set({ selected: next });
}

export function dismissError() {
  set({ error: null });
}

async function runDeep(token: string, base: ScanResult) {
  let state: ScanResult = { ...base, mode: "deep" };
  set({ scan: state, phase: "filesAndCaches" });

  // The user can pick items while the deep parts run; each update keeps those picks.
  const publish = (
    part: "caches" | "large",
    groups: Array<CleanupGroup | null>,
    warnings: string[],
    extra: Partial<ScanResult>,
  ) => {
    if (token !== currentToken) return;
    const before = state;
    state = mergeGroups(state, groups, {
      ...extra,
      warnings: [...state.warnings, ...warnings],
      partial: state.partial || (extra.partial ?? false),
    });
    const remaining = part === "caches" ? "large" : "caches";
    set({
      scan: state,
      phase: snapshot.phase === "filesAndCaches" ? remaining : null,
      selected: mergeSelection(snapshot.selected, before, state),
    });
  };

  const cachesPromise = rpc!
    .caches({ token })
    .then((part) => publish("caches", [part.group], part.warnings, {}))
    .catch((error) => publish("caches", [], [`Cache scan failed: ${errorText(error)}`], { partial: true }));

  const largePromise = rpc!
    .largeFiles({ token })
    .then((part) => {
      publish("large", [part.group], part.warnings, {
        includeLargeFiles: true,
        scannedRoots: part.roots,
        partial: part.truncated,
      });
    })
    .catch((error) => publish("large", [], [`Large-file scan failed: ${errorText(error)}`], { partial: true }));

  await Promise.allSettled([cachesPromise, largePromise]);
  if (token !== currentToken) return;

  const measurableIds = state.groups
    .filter((group) => group.id === "worktrees" || group.category === "caches")
    .flatMap((group) => group.items)
    .filter((item) => !item.bytesKnown)
    .map((item) => item.id);
  const batches = chunk(measurableIds, 6);
  if (batches.length > 0) set({ phase: "measure" });

  for (let index = 0; index < batches.length; index += 1) {
    if (token !== currentToken) return;
    set({
      progress: {
        current: index + 1,
        total: batches.length,
        label: "Measuring sizes",
      },
    });
    try {
      const sizes = await rpc!.measure({ token, ids: batches[index]! });
      if (token !== currentToken) return;
      state = applySizes(state, sizes.items);
      set({ scan: state });
    } catch (error) {
      if (token !== currentToken) return;
      state = {
        ...state,
        warnings: [...state.warnings, `Size measurement failed: ${errorText(error)}`],
      };
      set({ scan: state });
    }
  }

  const stillUnknown = state.groups
    .filter((group) => group.id === "worktrees" || group.category === "caches")
    .flatMap((group) => group.items)
    .some((item) => !item.bytesKnown);
  if (stillUnknown) {
    state = {
      ...state,
      sizesMeasured: false,
      partial: true,
      warnings: [
        ...state.warnings,
        "Some folder sizes could not be measured within the time limit; run Deep scan again.",
      ],
    };
  } else {
    state = { ...state, sizesMeasured: true };
  }

  set({
    scan: state,
    selected: mergeSelection(snapshot.selected, snapshot.scan, state),
    busy: null,
    phase: null,
    progress: null,
    updatedAt: new Date().toISOString(),
  });
}

/** Starts a scan; a completed scan is replaced only by an explicit new scan. */
export async function startScan(mode: ScanMode) {
  if (!rpc || snapshot.busy) return;
  const token = newToken();
  currentToken = token;
  set({
    token,
    busy: mode,
    phase: "quick",
    progress: null,
    error: null,
    failures: [],
    lastRun: null,
    lastTitles: {},
    scan: null,
    selected: new Set(),
    updatedAt: null,
    restored: false,
  });

  try {
    const base = await rpc.scan({ token });
    if (token !== currentToken) return;
    set({
      scan: base,
      selected: defaultSelection(base),
      updatedAt: new Date().toISOString(),
    });
    if (mode === "quick") {
      set({ busy: null, phase: null });
      return;
    }
    await runDeep(token, base);
  } catch (error) {
    if (token !== currentToken) return;
    set({ error: errorText(error), busy: null, phase: null, progress: null });
  }
}

export async function cleanSelected() {
  if (!rpc || snapshot.busy || !snapshot.scan || snapshot.selected.size === 0) return;
  const targets = itemsOf(snapshot.scan).filter((item) => snapshot.selected.has(item.id));
  const token = snapshot.token;
  const titles = Object.fromEntries(targets.map((item) => [item.id, item.title]));

  set({
    busy: "clean",
    phase: "clean",
    progress: null,
    error: null,
    failures: [],
    lastRun: { freedBytes: 0, trashedBytes: 0, results: [] },
    lastTitles: titles,
  });

  const results: CleanItemResult[] = [];
  let freed = 0;
  let trashed = 0;
  for (let index = 0; index < targets.length; index += 1) {
    if (token !== currentToken) return;
    const item = targets[index]!;
    set({ progress: { current: index + 1, total: targets.length, label: item.title } });
    try {
      const result = await rpc.cleanItem({ token, id: item.id, expectedRisk: item.risk });
      results.push(result);
      if (result.ok && result.trashed) trashed += result.bytes;
      else if (result.ok) freed += result.bytes;
    } catch (error) {
      results.push({ id: item.id, ok: false, bytes: 0, trashed: false, message: errorText(error) });
    }
    if (token !== currentToken) return;
    set({ lastRun: { freedBytes: freed, trashedBytes: trashed, results: [...results] } });
  }

  const failed = results.filter((entry) => !entry.ok);
  const removed = new Set(results.filter((entry) => entry.ok).map((entry) => entry.id));
  const current = snapshot.scan;
  const nextScan = current
    ? summarize(
        current,
        current.groups
          .map((group) => ({ ...group, items: group.items.filter((item) => !removed.has(item.id)) }))
          .filter((group) => group.items.length > 0),
      )
    : current;
  const nextSelected = new Set([...snapshot.selected].filter((id) => !removed.has(id)));
  set({
    scan: nextScan,
    selected: nextSelected,
    failures: failed.map((entry) => `${titles[entry.id] ?? entry.id}: ${entry.message ?? "failed"}`),
    busy: null,
    phase: null,
    progress: null,
    updatedAt: new Date().toISOString(),
  });
}
