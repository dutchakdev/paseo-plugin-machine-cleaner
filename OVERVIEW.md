# Machine Cleaner

Machine Cleaner finds the disk space that Paseo and development tools leave behind on the machine
running the Paseo daemon, shows enough context to decide what is safe to remove, and deletes only
what you confirm.

It is built for the gap between "Paseo mostly cleans up after itself" and a machine that has been
used for months: an orphaned worktree after a crash, a workspace whose folder was deleted, a managed
plugin copy that is no longer loaded, a branch whose upstream is gone, package-manager caches,
Xcode DerivedData, and a few very large files that no single tool reports.

On Paseo 0.21 and later, the screen follows the interface text size in Appearance.

## How it works

The disk meter shows used, reserved and available space on the drive that holds Paseo data.
It refreshes every minute while the screen is open, when a scan starts and after cleanup.
The selection summary estimates how much space cleanup can free across all selected locations.
It counts files going to the Trash separately because they still take up space.

Opening the screen starts a quick scan of Paseo state. It then continues automatically with the deep
parts: developer and app caches, large files under configured roots, and folder sizes. Each part is
published as it finishes, so one slow cache does not block the rest. Scans continue when the screen
is closed; reopening restores the last result, and only a new quick or deep scan replaces it.

The scan reads the machine, not the Paseo database. It uses the Paseo SDK only to list active
workspaces and agents and to archive broken workspaces. Worktrees and plugin copies are compared
with the worktrees root and the plugin registry in the daemon configuration. Nothing is uploaded and
the plugin makes no network requests.

## What it finds

- Orphaned worktrees under the Paseo worktrees root that no active workspace or agent references.
- Broken workspaces whose directory no longer exists.
- Managed plugin copies, plugin data and plugin settings that Paseo no longer loads.
- Local branches whose upstream was deleted and that are already merged into the baseline.
- Rotated daemon logs, old configuration backups and abandoned plugin install staging.
- Developer caches for npm, pnpm, Bun, Yarn, pip, uv, Poetry, Cargo, Go, Gradle, Xcode DerivedData,
  CocoaPods, Swift Package Manager, Homebrew, Playwright, Puppeteer, node-gyp, Electron and Deno.
  Maven and NuGet repositories are shown as review-only.
- App caches discovered in the platform cache folder: `~/Library/Caches`, sandbox containers and
  Group Containers on macOS; `~/.cache` on Linux; Windows temp files on Windows.
- Individual files above a configurable size threshold under the configured roots.

## Decision information

Every row shows size when measured, last change, last commit date and subject, branch, baseline,
uncommitted file counts, unmerged commit count, lock state and cache rebuild cost. A details view
shows the exact path, the full fact list and what a removal would lose. Git branches are marked
`ref only`: they are references, not files, so deleting one tidies the repository but frees almost
no disk space.

## Safety model

- Cleanup uses a short-lived plan tied to the daemon. An item's risk is compared with the risk shown
  at confirmation; a changed item is skipped with a reason.
- A worktree is never removed when Git status cannot be read, when it is locked, or when
  `git worktree remove` refuses. The plugin does not fall back to recursive deletion for a Git
  worktree.
- A worktree is removed without `--force` unless you confirmed it as destructive, so Git still
  refuses one that changed after the last check.
- Commits on a detached HEAD that no branch, tag or remote reaches make a worktree destructive.
  Ignored files that are not build output, such as `.env`, are listed, and the worktree is not
  pre-selected.
- Branches are deleted with `git branch -d`, so Git refuses an unmerged branch.
- Broken workspaces are archived through the Paseo SDK; no files are touched. A workspace whose
  folder may sit on an unmounted drive is shown for review and not pre-selected.
- Caches must sit below the user home and must not be reached through a symbolic link. Cache
  contents are removed while the directory itself is kept.
- Large files must sit inside a configured root and are never selected automatically. They go to
  the Trash (Recycle Bin on Windows), never straight to permanent deletion. Their space is freed
  when the Trash is emptied.
- Cache paths reported by tools are resolved from the user home, so project config cannot redirect
  a cache cleanup into a repository.
- Excluded paths from settings protect their own folder and every parent folder.
- Cleanups on a host run one item at a time; a second client waits instead of failing.

## Settings

Settings are stored for the host, so every client connected to the daemon sees the same values.

- Log retention and config-backup retention. The newest configuration backup is always kept.
- Worktree grace period: folders modified more recently are never offered.
- Scan plugin leftovers on or off.
- Measure developer caches on or off.
- Large-file threshold and comma-separated scan roots.
- Excluded paths.

## Requirements and limits

Requires Paseo 0.20 or newer. The daemon must run on the machine being cleaned. macOS and Linux are
tested; on Windows it uses `%LOCALAPPDATA%`, `%APPDATA%` and `%USERPROFILE%` paths and a Node
folder-size walker instead of `du`. Scan and cleanup tests run on Windows in CI; the screen has not
yet been tried on a Windows host.

Sizes are estimates of what a deletion may release. Hard links are counted once; APFS clones and
shared Docker layers may report more than a deletion frees. The pnpm and Bun caches are linked into
projects' `node_modules`, so clearing them can free far less than their size. A cache that is in use by a running
install or build can be only partially measured. Folder sizes that cannot be measured in time are
shown as `—` instead of a number.

Machine Cleaner does not empty the system Trash or Recycle Bin, does not remove Docker images or
volumes, and does not modify system caches that require administrator access. Those operations are
outside the plugin's current safety boundary.
