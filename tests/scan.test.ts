import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { diskUsageFromStats, expandHome, hasSymlinkBelow, isExcluded, isInside } from "../server/fs";

const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("disk usage", () => {
  it("keeps reserved space separate from both used and available space", () => {
    expect(diskUsageFromStats({ blocks: 100, bsize: 4096, bfree: 20, bavail: 15 })).toEqual({
      totalBytes: 409600,
      usedBytes: 327680,
      availableBytes: 61440,
    });
  });

  it("distinguishes a full disk from a filesystem with no capacity data", () => {
    const full = { blocks: 100, bsize: 4096, bfree: 0, bavail: 0 };
    expect(diskUsageFromStats(full)).toMatchObject({ usedBytes: 409600, availableBytes: 0 });
    expect(diskUsageFromStats({ ...full, blocks: 0 })).toBeNull();
  });
});

describe("isInside", () => {
  it("matches the parent itself and its descendants", () => {
    expect(isInside("/home/demo/.paseo", "/home/demo")).toBe(true);
    expect(isInside("/home/demo/.paseo/worktrees/a", "/home/demo")).toBe(true);
  });

  it("does not match a sibling with the same prefix", () => {
    expect(isInside("/home/demo2", "/home/demo")).toBe(false);
    expect(isInside("/home/demo", "/home/demo2")).toBe(false);
  });
});

describe("isExcluded", () => {
  it("protects descendants of an excluded path", () => {
    expect(isExcluded("/home/demo/Documents/taxes/2025.pdf", ["/home/demo/Documents/taxes"])).toBe(true);
  });

  it("protects a parent of an excluded path", () => {
    expect(isExcluded("/home/demo/Documents", ["/home/demo/Documents/taxes"])).toBe(true);
  });

  it("leaves unrelated paths alone", () => {
    expect(isExcluded("/home/demo/Downloads/a.zip", ["/home/demo/Documents"])).toBe(false);
    expect(isExcluded(null, ["/home/demo/Documents"])).toBe(false);
  });
});

describe("expandHome", () => {
  it("expands a leading tilde", () => {
    expect(expandHome("~").length).toBeGreaterThan(0);
    expect(expandHome("~/Downloads")).not.toContain("~");
    expect(expandHome("~/Downloads")).toContain("Downloads");
  });
});

describe("hasSymlinkBelow", () => {
  it("detects a symbolic link between the base and the path", async () => {
    const root = await mkdtemp(join(tmpdir(), "cleaner-symlink-"));
    temporary.push(root);
    const real = join(root, "real");
    await mkdir(real);
    await writeFile(join(real, "file.txt"), "data");
    const link = join(root, "link");
    await symlink(real, link);

    expect(await hasSymlinkBelow(root, join(real, "file.txt"))).toBe(false);
    expect(await hasSymlinkBelow(root, join(link, "file.txt"))).toBe(true);
  });
});
