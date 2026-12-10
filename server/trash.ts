import { lstat, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative } from "node:path";
import { run } from "./scan";

export interface TrashOutcome {
  ok: boolean;
  /** Where the file went, or null when it was not moved. */
  location: string | null;
  message: string | null;
}

const failed = (message: string): TrashOutcome => ({ ok: false, location: null, message });

async function existsNoFollow(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** The topmost directory above `path` that still sits on the same device: its mount point. */
async function mountRoot(path: string): Promise<string> {
  let current = dirname(path);
  const device = (await stat(current)).dev;
  for (;;) {
    const parent = dirname(current);
    if (parent === current) return current;
    let parentDevice: number;
    try {
      parentDevice = (await stat(parent)).dev;
    } catch {
      return current;
    }
    if (parentDevice !== device) return current;
    current = parent;
  }
}

/** True when `path` lives on the same device as the user home, so the home trash can take it. */
async function onHomeDevice(path: string): Promise<boolean> {
  const [file, home] = await Promise.all([stat(path), stat(homedir())]);
  return file.dev === home.dev;
}

function splitName(name: string): { stem: string; extension: string } {
  const extension = extname(name);
  return extension && extension !== name
    ? { stem: name.slice(0, -extension.length), extension }
    : { stem: name, extension: "" };
}

function renameError(error: unknown, path: string): TrashOutcome {
  const code = (error as { code?: string }).code;
  if (code === "EXDEV") {
    return failed(`Could not move ${path} to the Trash: it sits on another volume. Nothing was deleted.`);
  }
  return failed(
    `Could not move ${path} to the Trash: ${error instanceof Error ? error.message : String(error)}. Nothing was deleted.`,
  );
}

/** Percent-encodes a path for a `.trashinfo` `Path=` key, keeping the separators. */
export function encodeTrashPath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function localTimestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/**
 * freedesktop.org Trash spec: the home trash for files on the home device, otherwise
 * `$topdir/.Trash-$uid`. The `.trashinfo` file is created first with an exclusive flag so it
 * reserves the name; desktop file managers can then restore the file.
 */
async function freedesktopTrash(path: string): Promise<TrashOutcome> {
  const uid = process.getuid?.();
  let trashDir: string;
  let recordedPath: string;
  if (await onHomeDevice(path)) {
    const dataHome = process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
    trashDir = join(dataHome, "Trash");
    recordedPath = path;
  } else {
    if (uid === undefined) return failed("Could not resolve the user id for the volume trash. Nothing was deleted.");
    const topdir = await mountRoot(path);
    trashDir = join(topdir, `.Trash-${uid}`);
    recordedPath = relative(topdir, path);
  }
  const infoPath = (name: string) => join(trashDir, "info", `${name}.trashinfo`);
  try {
    await mkdir(join(trashDir, "files"), { recursive: true, mode: 0o700 });
    await mkdir(join(trashDir, "info"), { recursive: true, mode: 0o700 });
  } catch (error) {
    return failed(
      `Could not prepare the Trash at ${trashDir}: ${error instanceof Error ? error.message : String(error)}. Nothing was deleted.`,
    );
  }

  const info = `[Trash Info]\nPath=${encodeTrashPath(recordedPath)}\nDeletionDate=${localTimestamp(new Date())}\n`;
  const { stem, extension } = splitName(basename(path));
  for (let attempt = 1; attempt <= 1000; attempt += 1) {
    const name = attempt === 1 ? `${stem}${extension}` : `${stem}.${attempt}${extension}`;
    const target = join(trashDir, "files", name);
    try {
      await writeFile(infoPath(name), info, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST") continue;
      return failed(`Could not write the Trash record: ${error instanceof Error ? error.message : String(error)}.`);
    }
    if (await existsNoFollow(target)) {
      await rm(infoPath(name), { force: true });
      continue;
    }
    try {
      await rename(path, target);
      return { ok: true, location: target, message: null };
    } catch (error) {
      await rm(infoPath(name), { force: true });
      return renameError(error, path);
    }
  }
  return failed("The Trash already holds too many files with this name. Nothing was deleted.");
}

/** macOS: `~/.Trash` for the startup volume, `<volume>/.Trashes/<uid>` for other volumes. */
async function macTrash(path: string): Promise<TrashOutcome> {
  let trashDir: string;
  if (await onHomeDevice(path)) {
    trashDir = join(homedir(), ".Trash");
  } else {
    const uid = process.getuid?.();
    if (uid === undefined) return failed("Could not resolve the user id for the volume trash. Nothing was deleted.");
    trashDir = join(await mountRoot(path), ".Trashes", String(uid));
  }
  try {
    await mkdir(trashDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return failed(
      `Could not prepare the Trash at ${trashDir}: ${error instanceof Error ? error.message : String(error)}. Nothing was deleted.`,
    );
  }
  const { stem, extension } = splitName(basename(path));
  let target = join(trashDir, `${stem}${extension}`);
  for (let attempt = 2; (await existsNoFollow(target)) && attempt <= 1000; attempt += 1) {
    target = join(trashDir, `${stem} ${attempt}${extension}`);
  }
  if (await existsNoFollow(target)) {
    return failed("The Trash already holds too many files with this name. Nothing was deleted.");
  }
  try {
    await rename(path, target);
    return { ok: true, location: target, message: null };
  } catch (error) {
    return renameError(error, path);
  }
}

/** Windows: the Recycle Bin through the .NET shell wrapper. The path travels in an env var. */
async function windowsRecycleBin(path: string): Promise<TrashOutcome> {
  const script =
    "Add-Type -AssemblyName Microsoft.VisualBasic; " +
    "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:CLEANER_TRASH_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')";
  const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    timeoutMs: 60_000,
    env: { CLEANER_TRASH_PATH: path },
  });
  if (!result.ok) {
    return failed(`Could not move ${path} to the Recycle Bin: ${result.stderr.trim() || "PowerShell failed"}.`);
  }
  if (await existsNoFollow(path)) return failed(`${path} is still in place after the Recycle Bin call.`);
  return { ok: true, location: null, message: null };
}

/**
 * Moves one regular file to the platform trash. It never falls back to a permanent delete: a file
 * that cannot be trashed stays where it is and the caller reports why.
 */
export async function moveToTrash(path: string): Promise<TrashOutcome> {
  try {
    if (process.platform === "win32") return await windowsRecycleBin(path);
    if (process.platform === "darwin") return await macTrash(path);
    return await freedesktopTrash(path);
  } catch (error) {
    return failed(
      `Could not move ${path} to the Trash: ${error instanceof Error ? error.message : String(error)}. Nothing was deleted.`,
    );
  }
}
