# Changelog

## 1.2.1 - 2026-12-30

### Fixed

- Fix Windows cache scans failing with `spawn EINVAL` when looking up package manager caches.

## 1.2.0 - 2026-12-21

### Added

- The host summary shows available, used and reserved space on the drive that holds Paseo data.
  It refreshes every minute while open, on scan and after cleanup. The low-space warning appears
  at 10% available or 20 GB, whichever is smaller.
- The selection summary separates space that cleanup can free immediately from files going to the Trash.

### Changed

- The Overview shows how much space each risk group accounts for. The bars span the full row on
  compact screens and at larger font sizes. Compact screens use shorter category rows, and scan
  progress shows which checks are still running.

## 1.1.4 - 2026-12-14

### Changed

- Respect the Paseo interface font size for findings, actions and confirmations.
- Identify Roman Dutchak as the package author and link to the dutchakdev GitHub profile.

## 1.1.3 - 2026-12-11

### Added

- The Overview tab links to the Machine Cleaner repository so users can star it on GitHub.

## 1.1.2 - 2026-12-11

### Fixed

- Each queued cleanup reads the current host settings before acting, so newly excluded paths and changes to large-file roots take effect.
- Cleanup rechecks workspace and agent references before removing worktree folders. Archiving a broken workspace now checks that its path and drive status still match the scan.
- Switching hosts during cleanup keeps late results from changing the new host's screen.
- Large-file scans skip excluded folders before choosing the 200 largest files.
- Cleanup confirmation shows estimated space freed immediately, bytes going to the Trash, and the number of selected items with unknown sizes separately.

## 1.1.1 - 2026-12-11

### Changed

- New listing preview `assets/preview.png` (16:10, the frame the registry renders cards in) in the
  palette and layout of the other dutchakdev plugins, built from the real cache screenshot. It is the first
  `media` image, so the directory card shows it, and it replaces the banner at the top of the
  README. The unused `assets/banner.png` is removed.

## 1.1.0 - 2026-12-10

### Safety

- A worktree on a detached HEAD with commits that no branch, tag or remote reaches is marked
  destructive and is no longer pre-selected. Before, removing it left those commits only in the
  reflog.
- Ignored files that are not build output, such as `.env`, are counted and listed. A worktree that
  holds them is no longer pre-selected.
- Worktrees confirmed as "review" are removed without `--force`, so Git refuses one that changed
  after the last check. `--force` is kept for worktrees confirmed as destructive.
- Large files go to the Trash (`~/.Trash`, the freedesktop.org Trash, or the Recycle Bin) instead
  of being deleted permanently. A file that cannot be trashed stays in place. Cleanup results list
  trashed bytes separately, because the Trash still holds them.
- Tools that report a cache path are asked from the user home. Before, project config in the
  daemon's working directory could point a cache at a folder inside a repository.

### Fixed

- Picks made during a deep scan are kept when caches, large files and sizes arrive. Before, each
  update reset the selection to the defaults.
- A broken workspace that may sit on an unmounted drive (its parent is missing too, or it is at a
  mount point) is marked for review and not pre-selected.
- A second cleanup on the same host waits for the first instead of failing every item. An item that
  is already gone counts as done with nothing freed; a gone worktree is pruned from Git.
- Project discovery for the branch scan runs in parallel within the scan's time budget.
- The pnpm and Bun caches say that they share files with `node_modules`, and the confirmation
  shows "up to" the selected size.

### Changed

- Scan and cleanup tests run on Windows in CI and before every release.

### Tests

- Integration tests for cleanup on real Git repositories: detached HEAD, ignored files, dirty,
  locked, excluded and late-changed worktrees, leftover folders, large files and caches.
- Tests for the Trash move: freedesktop `.trashinfo` records, name collisions, and a failed move
  that leaves the file in place.
- Tests for keeping picks during a deep scan, the cleanup queue, already removed items and
  unmounted drives.

## 1.0.0 - 2026-12-10

### Added

- Finds orphaned worktrees, broken workspaces, detached plugin copies, leftover branches, rotated
  logs and old configuration backups.
- Deep scan measures developer caches, app caches and large files, then fills folder sizes in
  batches with progress.
- Row facts show last change, last commit subject, branch, baseline, uncommitted file counts,
  unmerged commit count, lock state and cache rebuild cost.
- Overview, Findings and Operations views with category, risk and text filters, details, and a
  review-and-clean action.
- Results survive closing the plugin screen; only a new quick or deep scan replaces them.
- Host settings for log and backup retention, worktree grace, plugin leftovers, caches, large-file
  threshold and roots, and excluded paths.
- Cross-platform paths for macOS, Linux and Windows, including Windows cache locations and a Node
  folder-size walker when `du` is unavailable.

### Safety

- Worktrees with unreadable Git state, a lock, uncommitted changes, or a refused
  `git worktree remove` are skipped instead of deleted.
- A risk change between scan and confirmation skips the item.
- Caches must sit below the user home and outside symbolic links.
- Broken workspaces are archived through the Paseo SDK; branches use `git branch -d`.
