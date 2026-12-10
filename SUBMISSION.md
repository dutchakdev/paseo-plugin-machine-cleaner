# Registry submission sheet

Use this when opening the Paseo plugin registry submission form. Replace the placeholders with the
public source you choose.

**Title:** Machine Cleaner

**Source:** `<https://github.com/OWNER/paseo-machine-cleaner>` or `npm:@OWNER/paseo-plugin-machine-cleaner@VERSION`

**Short description:** Finds and removes the Paseo artifacts that quietly fill the disk: orphaned worktrees, broken workspaces, detached plugin copies, developer caches, leftover branches and large files.

**Categories:** Developer tools · Storage · System utilities

**Overview:** `OVERVIEW.md` is included in the package and is written in the registry's required order:
what it does, how it works, setup and supported systems, then settings, data access and limits.

**Interface images, in `media` order:**

1. `assets/screenshot-overview.png` — 1600×1000, 16:10 card thumbnail
2. `assets/screenshot-caches.png` — 1600×1000, 16:10
3. `assets/screenshot-worktrees.png` — 1600×1000, 16:10

**Icon:** `assets/icon.png`, 512×512 PNG.

## Before submitting

- Publish a public Git repository or an npm package. For npm, remove `"private": true` from
  `package.json`, set `repository.type` and `repository.url`, then publish the checked version.
- Confirm the package contains `paseo-plugin.json`, both runtime entries, every local module,
  `OVERVIEW.md`, `assets/`, and the manifest `media` paths.
- Install that exact version on a test daemon and confirm `paseo plugin ls` shows `running` with no
  error.
- Use the submission form so the issue receives the intake label. Registry IDs and local
  directories are not valid sources.

## Notes for the reviewer

- No accounts, tokens, network requests or telemetry.
- The plugin scans the daemon host only. It uses the Paseo SDK to list active workspaces and agents
  and to archive broken workspaces; everything else is filesystem and Git inspection.
- Destructive actions re-check state before removing an item. Worktrees with unreadable Git state,
  uncommitted changes, a lock, or a refused `git worktree remove` are skipped.
- Windows support is implemented with `%LOCALAPPDATA%`, `%APPDATA%`, `%USERPROFILE%` paths and a
  Node folder-size walker; it has not yet been verified on a real Windows host (see `OVERVIEW.md`).
