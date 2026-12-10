import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commandPath } from "../server/caches";
import { encodeTrashPath, moveToTrash } from "../server/trash";

const POSIX = process.platform !== "win32";
const saved = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME, PATH: process.env.PATH };
let base = "";
let home = "";

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "cleaner-trash-")));
  home = join(base, "home");
  await mkdir(home);
  process.env.HOME = home;
  process.env.XDG_DATA_HOME = join(home, ".local", "share");
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(base, { recursive: true, force: true });
});

function trashedPath(name: string): string {
  return process.platform === "darwin"
    ? join(home, ".Trash", name)
    : join(home, ".local", "share", "Trash", "files", name);
}

describe("encodeTrashPath", () => {
  it("percent-encodes segments and keeps separators", () => {
    expect(encodeTrashPath("/home/demo/My Files/ä.iso")).toBe("/home/demo/My%20Files/%C3%A4.iso");
  });
});

describe.skipIf(!POSIX)("moveToTrash", () => {
  it("moves the file into the home trash", async () => {
    const file = join(base, "big.iso");
    await writeFile(file, "data");
    const outcome = await moveToTrash(file);
    expect(outcome).toMatchObject({ ok: true, message: null, location: trashedPath("big.iso") });
    expect(existsSync(file)).toBe(false);
    expect(await readFile(trashedPath("big.iso"), "utf8")).toBe("data");
  });

  it("keeps both files when the name is already in the trash", async () => {
    const first = join(base, "a", "dup.zip");
    const second = join(base, "b", "dup.zip");
    await mkdir(join(base, "a"));
    await mkdir(join(base, "b"));
    await writeFile(first, "one");
    await writeFile(second, "two");
    const one = await moveToTrash(first);
    const two = await moveToTrash(second);
    expect(one.ok && two.ok).toBe(true);
    expect(one.location).not.toBe(two.location);
    expect(await readFile(one.location!, "utf8")).toBe("one");
    expect(await readFile(two.location!, "utf8")).toBe("two");
  });

  it.skipIf(process.platform === "darwin")("writes a freedesktop .trashinfo record", async () => {
    const file = join(base, "My Movie.mkv");
    await writeFile(file, "data");
    expect((await moveToTrash(file)).ok).toBe(true);
    const info = await readFile(join(home, ".local", "share", "Trash", "info", "My Movie.mkv.trashinfo"), "utf8");
    expect(info).toMatch(/^\[Trash Info\]\n/);
    expect(info).toContain(`Path=${encodeTrashPath(file)}\n`);
    expect(info).toMatch(/\nDeletionDate=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\n$/);
  });

  it("leaves the file in place when the trash cannot be prepared", async () => {
    const file = join(base, "stays.bin");
    await writeFile(file, "data");
    // A regular file where the trash folder should be makes mkdir fail.
    if (process.platform === "darwin") {
      await writeFile(join(home, ".Trash"), "");
    } else {
      await mkdir(join(home, ".local", "share"), { recursive: true });
      await writeFile(join(home, ".local", "share", "Trash"), "");
    }
    const outcome = await moveToTrash(file);
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain("Nothing was deleted");
    expect(existsSync(file)).toBe(true);
  });
});

describe.skipIf(!POSIX)("commandPath", () => {
  it("asks the tool from the user home, not the daemon's working directory", async () => {
    const bin = join(base, "bin");
    await mkdir(bin);
    const tool = join(bin, "fake-cache-tool");
    // Prints a cache path relative to where it runs, like a tool reading project config.
    await writeFile(tool, '#!/bin/sh\necho "$PWD/tool-cache"\n');
    await chmod(tool, 0o755);
    await mkdir(join(home, "tool-cache"));
    process.env.PATH = `${bin}:${saved.PATH ?? ""}`;

    expect(await commandPath({ bin: "fake-cache-tool", args: [] })).toBe(join(home, "tool-cache"));
  });
});
