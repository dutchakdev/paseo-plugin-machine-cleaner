# Changelog

## Unreleased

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
