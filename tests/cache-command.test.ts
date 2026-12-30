import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { commandPath } from "../server/caches";
import * as fs from "../server/fs";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("reports synchronous execFile errors without rejecting the scan", async () => {
  await expect(fs.run("invalid\0tool", [])).resolves.toMatchObject({
    ok: false, code: null, stdout: "", stderr: expect.any(String),
  });
});

it("tries a Windows package manager shim after the native command fails", async () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  vi.stubEnv("SystemRoot", "D:\\Windows");
  const run = vi.spyOn(fs, "run")
    .mockResolvedValueOnce({ ok: false, code: 1, stdout: "", stderr: "" })
    .mockResolvedValue({ ok: true, code: 0, stdout: homedir(), stderr: "" });

  const args = ["config", "get", "cache"];
  expect(await commandPath({ bin: "npm", args })).toBe(homedir());
  expect(run).toHaveBeenNthCalledWith(1, "npm", args, expect.anything());
  expect(run).toHaveBeenNthCalledWith(
    2,
    "D:\\Windows\\System32\\cmd.exe",
    ["/d", "/c", "npm.cmd", ...args],
    { cwd: homedir(), timeoutMs: 5_000 },
  );
});

it("keeps the native .exe fallback when Windows shims are unavailable", async () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  const run = vi.spyOn(fs, "run").mockImplementation(async (bin) => {
    const ok = bin === "pnpm.exe";
    return { ok, code: ok ? 0 : 1, stdout: ok ? homedir() : "", stderr: "" };
  });
  expect(await commandPath({ bin: "pnpm", args: ["store", "path"] })).toBe(homedir());
  expect(run).toHaveBeenCalledWith(expect.any(String), ["/d", "/c", "pnpm.bat", "store", "path"], expect.anything());
});

it("keeps arguments with shell metacharacters out of cmd.exe", async () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  const run = vi.spyOn(fs, "run").mockResolvedValue({ ok: false, code: 1, stdout: "", stderr: "" });
  expect(await commandPath({ bin: "yarn", args: ["cache", "dir&more"] })).toBeNull();
  expect(run.mock.calls.map(([bin]) => bin)).toEqual(["yarn", "yarn.exe"]);
});

it.runIf(process.platform === "win32")("reads a custom cache location from a real .cmd shim", async () => {
  const base = await mkdtemp(join(tmpdir(), "cleaner-shim-"));
  try {
    const cache = join(base, "custom cache", "_cacache");
    await mkdir(cache, { recursive: true });
    await writeFile(join(base, "fake-cache-tool.cmd"), '@if "%*"=="config get cache" echo %~dp0custom cache\r\n');
    vi.stubEnv("PATH", base);
    const command = { bin: "fake-cache-tool", args: ["config", "get", "cache"], child: "_cacache" };
    expect(await commandPath(command)).toBe(cache);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
