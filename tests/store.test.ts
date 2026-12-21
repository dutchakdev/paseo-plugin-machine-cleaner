import { describe, expect, it } from "vitest";
import type { Artifact, CleanupGroup, ScanPart, ScanResult } from "../shared/cleanup";
import {
  cleanSelected,
  configure,
  ensureHost,
  getSnapshot,
  mergeSelection,
  startScan,
  toggleItem,
  type RpcSet,
} from "../client/scan-store";

function item(id: string, selected: boolean): Artifact {
  return {
    id,
    kind: "log",
    title: id,
    detail: "",
    path: `/tmp/${id}`,
    bytes: 10,
    bytesKnown: true,
    updatedAt: null,
    facts: [],
    risk: "safe",
    selected,
    meta: {},
  };
}

function group(id: string, items: Artifact[], category: CleanupGroup["category"] = "paseo"): CleanupGroup {
  return { id, category, icon: "File", title: id, description: "", defaultSelected: false, bytes: 0, items };
}

function scan(groups: CleanupGroup[]): ScanResult {
  return {
    home: "/tmp/home",
    worktreesRoot: null,
    scannedAt: new Date().toISOString(),
    durationMs: 1,
    mode: "quick",
    includeLargeFiles: false,
    sizesMeasured: false,
    scannedRoots: [],
    partial: false,
    totalBytes: 0,
    selectedBytes: 0,
    summary: { safeBytes: 0, reviewBytes: 0, destructiveBytes: 0, count: 0 },
    groups,
    warnings: [],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("mergeSelection", () => {
  it("keeps the user's state for known items and defaults for new ones", () => {
    const before = scan([group("junk", [item("a", true), item("b", false)])]);
    const after = scan([group("junk", [item("a", true), item("b", false)]), group("caches", [item("c", true)])]);
    // The user cleared `a` and picked `b`.
    const next = mergeSelection(new Set(["b"]), before, after);
    expect([...next].sort()).toEqual(["b", "c"]);
  });

  it("drops ids that are no longer listed", () => {
    const before = scan([group("junk", [item("a", true)])]);
    const after = scan([group("junk", [])]);
    expect(mergeSelection(new Set(["a"]), before, after).size).toBe(0);
  });
});

describe("deep scan", () => {
  it("keeps picks made while caches and large files are still scanning", async () => {
    ensureHost(`host-${Math.random()}`);
    const caches = deferred<ScanPart>();
    const rpc: RpcSet = {
      scan: async () => scan([group("junk", [item("a", true), item("b", false)])]),
      caches: () => caches.promise,
      largeFiles: async () => ({
        scannedAt: "",
        durationMs: 0,
        group: null,
        warnings: [],
        roots: [],
        truncated: false,
      }),
      measure: async () => ({ items: [] }),
      cleanItem: async () => {
        throw new Error("not used");
      },
    };
    configure(rpc);

    const running = startScan("deep");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getSnapshot().phase).toBe("caches");
    expect(getSnapshot().selected.has("a")).toBe(true);
    toggleItem("a");
    toggleItem("b");

    caches.resolve({ scannedAt: "", durationMs: 0, group: group("caches", [item("c", false)], "caches"), warnings: [] });
    await running;

    expect(getSnapshot().phase).toBeNull();
    const { selected, busy, scan: result } = getSnapshot();
    expect(busy).toBeNull();
    expect(result?.groups.map((entry) => entry.id)).toContain("caches");
    expect([...selected].sort()).toEqual(["b"]);
  });
});

it.each([true, false])("ignores a previous host's cleanup response (success: %s)", async (success) => {
  ensureHost("first");
  const reply = deferred<void>();
  const scanItems = async () => scan([group("junk", [item("shared-id", true)])]);
  configure({
    scan: scanItems,
    caches: async () => { throw new Error("unused"); },
    largeFiles: async () => { throw new Error("unused"); },
    measure: async () => ({ items: [] }),
    cleanItem: async ({ id }) => {
      await reply.promise;
      if (!success) throw new Error("old host disconnected");
      return { id, ok: true, bytes: 10, trashed: false, message: null };
    },
  });
  await startScan("quick");
  const cleaning = cleanSelected();
  ensureHost("second");
  await startScan("quick");
  const before = getSnapshot();
  reply.resolve();
  await cleaning;
  expect(getSnapshot()).toBe(before);
});
