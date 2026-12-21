import { describe, expect, it } from "vitest";
import { estimateSelection, isLowSpace } from "../client/space";

const GB = 1024 ** 3;

describe("isLowSpace", () => {
  it("warns at 10% on small drives and caps the warning at 20 GB on large drives", () => {
    for (const [totalBytes, threshold] of [[120 * GB, 12 * GB], [4096 * GB, 20 * GB]]) {
      expect(isLowSpace({ totalBytes, availableBytes: threshold })).toBe(true);
      expect(isLowSpace({ totalBytes, availableBytes: threshold + 1 })).toBe(false);
    }
  });
});

describe("estimateSelection", () => {
  const file = { kind: "large-file", bytes: 3 * GB, bytesKnown: true } as const;
  const unknown = { kind: "worktree", bytes: GB, bytesKnown: false } as const;

  it("excludes Trash and unmeasured items from the immediate estimate", () => {
    expect(estimateSelection([file, unknown, { kind: "cache", bytes: GB, bytesKnown: true }])).toEqual({
      selectedBytes: 4 * GB, immediateBytes: GB, trashBytes: 3 * GB, unknownCount: 1,
    });
  });

  it("distinguishes a Trash-only selection from unknown savings", () => {
    expect(estimateSelection([file]).immediateBytes).toBe(0);
    expect(estimateSelection([unknown])).toMatchObject({ immediateBytes: null, selectedBytes: null });
    expect(estimateSelection([unknown, file]).immediateBytes).toBeNull();
  });
});
