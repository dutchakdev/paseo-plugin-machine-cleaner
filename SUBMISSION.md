# Registry submission sheet

Use this when opening the Paseo plugin registry submission form. Replace the placeholders with the
public source you choose.

**Title:** Machine Cleaner

**Source:** `https://github.com/dutchakdev/paseo-plugin-machine-cleaner` (Git, commit `<release commit>`)

**Short description:** Finds and removes the Paseo artifacts that quietly fill the disk: orphaned worktrees, broken workspaces, detached plugin copies, developer caches, leftover branches and large files.

**Categories:** `daemon-management`, `git`

**Overview:** `OVERVIEW.md` is included in the package and is written in the registry's required order:
what it does, how it works, setup and supported systems, then settings, data access and limits.

**Interface images, in `media` order:**

1. `assets/screenshot-overview.png` — 1600×1000, 16:10 card thumbnail
2. `assets/screenshot-caches.png` — 1600×1000, 16:10
3. `assets/screenshot-worktrees.png` — 1600×1000, 16:10

**Icon:** `assets/icon.png`, 512×512 PNG.

## Registry record

The prepared record pins the Git commit (no npm release is required for a Git listing):

```json
{
  "id": "dutchakdev/machine-cleaner",
  "artifact": {
    "kind": "git",
    "remote": "https://github.com/dutchakdev/paseo-plugin-machine-cleaner.git",
    "commit": "<release commit>"
  },
  "repository": {
    "url": "https://github.com/dutchakdev/paseo-plugin-machine-cleaner",
    "commit": "<release commit>"
  },
  "categories": ["daemon-management", "git"],
  "submittedAt": "2026-12-10T16:35:00Z",
  "submittedBy": "dutchakdev"
}
```

The local registry branch `add-machine-cleaner` in a fork of `getpaseo/plugins` contains this record.

## Before submitting

- Create the public GitHub repository `dutchakdev/paseo-plugin-machine-cleaner` and push commit
  `<release commit>`. A Git listing does not require an npm release.
- Confirm the packaged contents: `paseo-plugin.json`, both runtime entries, every local module,
  `OVERVIEW.md`, `LICENSE`, `assets/`, and the manifest `media` paths. `npm run check` and
  `node scripts/release.mjs check` cover this locally.
- Install that exact commit on a test daemon and confirm `paseo plugin ls` shows `running` with no
  error.
- Use the submission form so the issue receives the intake label. Registry IDs and local
  directories are not valid sources. The prepared record can also be opened as a pull request.

## Notes for the reviewer

- No accounts, tokens, network requests or telemetry.
- The plugin scans the daemon host only. It uses the Paseo SDK to list active workspaces and agents
  and to archive broken workspaces; everything else is filesystem and Git inspection.
- Destructive actions re-check state before removing an item. Worktrees with unreadable Git state,
  uncommitted changes, a lock, or a refused `git worktree remove` are skipped.
- Windows support is implemented with `%LOCALAPPDATA%`, `%APPDATA%`, `%USERPROFILE%` paths and a
  Node folder-size walker; it has not yet been verified on a real Windows host (see `OVERVIEW.md`).
