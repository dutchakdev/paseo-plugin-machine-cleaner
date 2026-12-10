import { describe, expect, it } from "vitest";
import { formatBytes, formatDate, formatWhen, isoToMs } from "../shared/format";

describe("formatBytes", () => {
  it("handles zero and negative values", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-5)).toBe("0 B");
    expect(formatBytes(Number.NaN)).toBe("0 B");
  });

  it("uses binary units with one decimal for small values", () => {
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(10 * 1024 * 1024)).toBe("10.0 MB");
  });

  it("drops the decimal for large values in a unit", () => {
    expect(formatBytes(150 * 1024 * 1024)).toBe("150 MB");
  });
});

describe("formatWhen", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");

  it("uses relative time for the last week", () => {
    expect(formatWhen(now - 2 * 86_400_000, now)).toBe("2 days ago");
    expect(formatWhen(now - 3 * 60_000, now)).toBe("3 min ago");
  });

  it("uses an absolute date after a week", () => {
    const old = now - 30 * 86_400_000;
    expect(formatWhen(old, now)).toBe(formatDate(old));
  });
});

describe("isoToMs", () => {
  it("parses valid timestamps and rejects invalid ones", () => {
    expect(isoToMs("2026-12-10T12:00:00Z")).toBe(Date.parse("2026-12-10T12:00:00Z"));
    expect(isoToMs("not a date")).toBeNull();
    expect(isoToMs(null)).toBeNull();
  });
});
