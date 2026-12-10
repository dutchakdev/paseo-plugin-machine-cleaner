# Registry submission sheet

How Machine Cleaner got listed on [paseo.sh/plugins](https://paseo.sh/plugins). The registry pins
the npm release, so later versions arrive as automatic bump pull requests.

**Status:** listed as
[`dutchakdev/machine-cleaner`](https://paseo.sh/plugins/dutchakdev/machine-cleaner), version 1.1.0.
Review passed (score 4) in [#5248](https://github.com/getpaseo/plugins/pull/5248), merged on
2026-12-10.

## Submit

Open the prefilled form:
[Submit a plugin](https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml&title=Machine%20Cleaner&source=https%3A%2F%2Fwww.npmjs.com%2Fpackage%2Fpaseo-plugin-machine-cleaner%2Fv%2F1.1.0)

| Field          | Value                                                                       |
| -------------- | --------------------------------------------------------------------------- |
| **Title**      | Machine Cleaner                                                              |
| **Source**     | `https://www.npmjs.com/package/paseo-plugin-machine-cleaner/v/1.1.0`         |
| **Categories** | Daemon management (first), Utils                                            |

Submitted on 2026-12-10 as [issue #5247](https://github.com/getpaseo/plugins/issues/5247); review
pull request [#5248](https://github.com/getpaseo/plugins/pull/5248).

The form has no notes field. Add [Notes for the reviewer](#notes-for-the-reviewer) to the issue
body by editing the issue after it is created; the reviewer reads the issue.

Only the issue form applies the `submission` label that starts intake. Don't open a pull request
with a record under `plugins/`: the reviewer writes that record, and `publishedAt` and `reviewedAt`
are required there.

## What the review pins

```json
{
  "id": "dutchakdev/machine-cleaner",
  "artifact": {
    "kind": "npm",
    "package": "paseo-plugin-machine-cleaner",
    "version": "1.1.0",
    "resolved": "https://registry.npmjs.org/paseo-plugin-machine-cleaner/-/paseo-plugin-machine-cleaner-1.1.0.tgz",
    "integrity": "sha512-yv50sMeM3CLRP9kMdDUXXeudRBozLXhhjD4NRswlIJCGH/djQRmAX0R5P/3+BdoSD85rP7m7/bGqn19sOAPYiw=="
  },
  "repository": {
    "url": "https://github.com/dutchakdev/paseo-plugin-machine-cleaner",
    "commit": "bb8c10d47dcf5be9f282fe0b79e49ac8dec2a5ed"
  },
  "categories": ["daemon-management", "utils"]
}
```

The integrity matches the tarball on npm. Against `getpaseo/plugins`,
`node scripts/validate.ts --online --changed` reported only the fields the reviewer sets:
`publishedAt` and `reviewedAt`.

**Listing material in the package:** `OVERVIEW.md`, written in the registry's order (what it does,
how it works, setup and supported systems, then settings, data access and limits), the 512×512
`assets/icon.png`, and three 1600×1000 screenshots in `paseo-plugin.json` `media` order:
`assets/screenshot-overview.png`, `assets/screenshot-caches.png`, `assets/screenshot-worktrees.png`.

## Before submitting

- `npm run check` and `node scripts/release.mjs check` pass on the release commit.
- Install the pinned version on a test daemon (`paseo plugin install npm:paseo-plugin-machine-cleaner@1.1.0`)
  and confirm `paseo plugin ls` shows `running` with no error. Run a quick and a deep scan.

## Notes for the reviewer

- **Artifact:** 1.1.0 was published by the Release workflow through npm trusted publishing, with a
  provenance statement for commit `bb8c10d` (tag `v1.1.0`). 1.0.0 was published by hand and has no
  provenance. `0.0.0-stage` is npm's staged-publishing placeholder, not a release.
- **Access:** no accounts, tokens, network requests or telemetry. The plugin scans the daemon host
  only. It uses the Paseo SDK to list active workspaces and agents and to archive broken workspaces.
  Everything else is filesystem and Git inspection.
- **Subprocesses:** `git` and `du` with fixed arguments through `execFile`, never a shell string.
  Cache-path probes (`npm config get cache`, `pnpm store path`, `yarn cache dir`, `pip cache dir`,
  `uv cache dir`, `go env`) run in the user home. On Windows, large files go to the Recycle Bin
  through PowerShell, with the path passed in an environment variable.
- **Destructive actions** re-check state before removing an item:
  - worktrees with unreadable Git state, uncommitted changes, a lock, commits on a detached HEAD
    that nothing else reaches, or ignored files that are not build output are never pre-selected;
  - `git worktree remove` runs without `--force` unless the user confirmed the item as destructive,
    and a refusal is never followed by a recursive delete;
  - large files go to the platform Trash instead of being deleted.
- **Platforms:** macOS is tested by hand. Scan and cleanup tests run on macOS, Linux and Windows in
  CI and before every release. The screen has not yet been tried on a Windows host
  (see `OVERVIEW.md`).
