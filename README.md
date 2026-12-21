![Machine Cleaner: free the disk, keep the work. The cache findings view with 18.9 GB selected to free out of 35.4 GB found.](assets/preview.png)

# Machine Cleaner

A [Paseo](https://paseo.sh) plugin that finds what fills the disk on the machine its daemon runs on,
shows enough context to make a decision, and removes only what you approve.

In Paseo 0.21 and later, adjust **Settings → Appearance → Interface** to resize labels, findings and confirmation text. Older clients keep the original sizes.

Paseo keeps itself tidy most of the time. The gaps appear after crashes, interrupted updates,
abandoned agents and deleted projects: worktree folders nothing references, workspaces whose
directory is gone, a managed plugin copy that is no longer loaded, branches whose upstream vanished,
old daemon logs. A machine also collects developer caches and a few very large files that no single
tool reports.

## Two scans, three views

The disk meter tracks the drive that holds Paseo data. It warns when available space falls to
10% or 20 GB, whichever is smaller. The selection summary estimates immediate savings across
all selected locations and shows how much will move to the Trash separately.

- Opening the screen starts a **quick scan**, then automatically continues with the **deep parts**:
  developer caches, app caches, large files, and sizes. Each part is published as soon as it
  finishes, so one slow cache cannot block the rest.
- **Quick scan** alone reads only Paseo state and skips directory sizes.
- **Deep scan** adds caches and large files under configured roots, then measures folder sizes in
  batches. A size that cannot be measured in time stays shown as `—`.
- **Cleaning** runs one item per RPC and shows progress, so many worktrees or a slow disk cannot
  exceed a single request's timeout.

Scans keep running when the screen closes. Reopening the plugin restores the last scan and its
selection; only **Quick scan** or **Deep scan** replace it. The daemon keeps the cleanup plan for 12
hours, so you can come back and clean without rescanning. A full Paseo restart starts a fresh
session.

The screen has three tabs:

| Tab            | Content                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| **Overview**   | Category sizes and item counts, space by risk level, and scan notes                                  |
| **Findings**   | Filters by category, risk and text; group cards with checkboxes; details for every item; clean action |
| **Operations** | Last scan scope and duration, warnings, and the result of the last cleanup                            |

Every row carries the facts needed to decide: size, last change, last commit subject, branch,
baseline branch, uncommitted file counts, unmerged commit count, lock state, and cache rebuild cost.
The **info** button opens full details and the exact path.

## What it finds

| Category                   | What it is                                                                                     | Default   |
| -------------------------- | ---------------------------------------------------------------------------------------------- | --------- |
| Orphaned worktrees         | Folders under the worktrees root that no active workspace or agent references                   | Selected when clean, merged, unlocked |
| Detached plugin leftovers  | Managed plugin copies, `plugin-data` and `plugin-settings` for plugins Paseo no longer loads    | Off       |
| Broken workspaces          | Workspaces whose directory no longer exists; archiving clears the sidebar entry                 | Selected, unless the drive may be unmounted |
| Leftover branches          | Local branches whose upstream was deleted and that are already merged into the baseline         | Off       |
| Logs & leftovers           | Rotated daemon logs, old config backups, abandoned `.staging`; the newest backup is kept        | Selected  |
| Developer caches           | npm, pnpm, Bun, Yarn, pip, uv, Poetry, Cargo, Go, Gradle, Xcode DerivedData, CocoaPods, SwiftPM, Homebrew, Playwright, Puppeteer, node-gyp, Electron, Deno, Maven, NuGet | Off |
| App caches                 | Dynamically discovered app caches in `~/Library/Caches`, sandbox containers and `~/.cache`, plus Windows temp | Off |
| Large files                | Individual files above the threshold under the configured roots (default `~/Downloads, ~/Desktop`) | Off       |

A worktree is never pre-selected when it has uncommitted files, commits outside the baseline, a git
lock, or a Git status that could not be read. It is also left unselected when:

- **It has commits on a detached HEAD that no branch, tag or remote reaches.** Removing the
  worktree would leave them only in the reflog, so the worktree is marked destructive.
- **It holds ignored files that are not build output, such as `.env` or local config.**
  `git worktree remove` deletes ignored files without asking, so the row lists them. Dependency
  and build folders (`node_modules`, `dist`, `.next`, `target`, `.venv`…) and logs don't count.

A worktree is removed with plain `git worktree remove`, so Git refuses one that changed after the
last check. `--force` is used only for a worktree you confirmed as destructive. Git also refuses a
worktree with submodules without `--force`; remove that one by hand. Large files are always user
data and start unselected.

## How it decides

```mermaid
flowchart TD
  A[Scan] --> B[List active workspaces and agents]
  B --> C{Both lists complete?}
  C -- no --> D[Skip orphan worktrees and warn]
  C -- yes --> E[Collect every referenced directory]
  E --> F[Walk the worktrees root]
  F --> G{Referenced?}
  G -- yes --> H[Leave alone]
  G -- no --> I[Measure size and inspect Git state]
  I --> J[Offer with facts and risk]
  A --> K[Compare config.json plugins with plugins/]
  K --> L[Offer detached copies]
  A --> M[Inspect project branches]
  M --> N[Offer merged branches with a gone upstream]
  A --> O[Deep scan: measure caches]
  O --> P[Deep scan: rank large files]
```

The scan reads the machine, not the Paseo database. Nothing leaves the host. App-cache discovery is
modelled on [PureMac](https://github.com/momenbasel/PureMac): enumerate the platform cache root
instead of hardcoding app names, keep unknown app caches review-only, and never treat purgeable disk
space as junk.

Cleanup re-scans before touching anything and only accepts IDs the fresh scan produced. The client
also sends the risk it showed at confirmation; if an item's risk changed, the item is skipped with a
reason. Cleanups on one host run one item at a time: a second client waits its turn instead of
failing, and an item another client already removed is reported as done with nothing freed.

Picks you make while a deep scan is still running are kept; only newly found items start with their
default. A broken workspace whose parent folder is missing too, or that sits at a mount point
(`/Volumes/…`, `/media/…`, `/mnt/…`, a missing drive letter), is shown for review and not pre-selected:
the project may live on a drive that is unplugged right now.

The pnpm and Bun caches share files with projects' `node_modules` through hard links or clones, so
clearing them frees only what no project still uses. Their rows say so, and the confirmation shows
"up to" the selected size.

Removal guards:

- worktrees and leftover folders must sit inside the configured worktrees root or `PASEO_HOME`;
- logs, backups and plugin copies must sit inside `PASEO_HOME`;
- caches must sit at least two levels below the user home and must not sit behind a symbolic link;
  their contents are emptied and the directory itself is kept. Tools that report their cache path
  (`npm`, `pnpm`, `yarn`, `pip`, `uv`, `go`) are asked from the user home, so project config in the
  daemon's working directory cannot point a "cache" at a folder inside a repository;
- excluded paths from Settings protect their own folders and every parent folder from recursive
  deletion;
- large files must sit inside the configured large-file roots, and they go to the Trash instead of
  being deleted: `~/.Trash` on macOS, the freedesktop.org Trash on Linux (restorable from the file
  manager), the Recycle Bin on Windows. A file on another volume goes to that volume's trash
  (`.Trashes/<uid>` or `.Trash-<uid>`). If the move fails, the file stays where it is. The space
  comes back when you empty the Trash, so the cleanup result lists these bytes separately from the
  freed ones;
- worktrees go through `git worktree remove`, with `--force` only for a worktree confirmed as
  destructive; a refusal, a lock, or an unreadable Git status stops the item. The plugin never falls
  back to `rm` for a git worktree;
- branches go through `git branch -d`, so git refuses anything not merged;
- broken workspaces are archived through the Paseo SDK, which touches no files.

## Screenshots

![Overview](assets/screenshot-overview.png)

![Developer caches](assets/screenshot-caches.png)

![Worktree details](assets/screenshot-worktrees.png)

## Install

Plugins must be enabled daemon-wide first, under **Settings → Plugins → Enable plugins** (the root
`pluginsEnabled` field in `~/.paseo/config.json`). Then pick a source:

| Source                                                             | Command                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------- |
| [Plugin directory](https://paseo.sh/plugins), the reviewed version | `paseo plugin add dutchakdev/machine-cleaner`           |
| npm, the newest release before the directory picks it up           | `paseo plugin install npm:paseo-plugin-machine-cleaner` |

The [directory listing](https://paseo.sh/plugins/dutchakdev/machine-cleaner) is the default. `paseo plugin ls`
should then show `machine-cleaner` as `running`, and `paseo plugin update machine-cleaner` pulls
later releases from the same source. Requires Paseo 0.20 or newer.

## Open it

- Sidebar links (above the project list): **Machine Cleaner** (eraser icon).
- Command Center (`Cmd/Ctrl+K`): **Machine Cleaner**.
- Settings → Plugins → **Machine Cleaner** for thresholds and scan roots.

## Settings

Settings apply to the host being cleaned, so every client connected to that daemon sees the same
values.

| Setting                     | Default       | Meaning                                                              |
| --------------------------- | ------------- | -------------------------------------------------------------------- |
| Log retention               | 3 days        | Rotated daemon logs older than this are offered                      |
| Backup retention            | 7 days        | `config.json.bak*` copies older than this are offered, except newest |
| Worktree grace period       | 15 min        | Worktree folders modified more recently are never offered            |
| Scan plugin leftovers       | On            | Compare `plugins/` with the registered list and find orphaned data   |
| Measure developer caches    | On            | Deep scans size package-manager and build caches                     |
| Large-file threshold        | 500 MB        | Deep scans list files at least this large                            |
| Large-file scan roots       | `~/Downloads, ~/Desktop` | Comma/newline separated; `~` is expanded                  |
| Excluded paths              | empty         | No scan or cleanup may touch these paths or their parents            |

## Requirements

No accounts, tokens or network access. Requires Paseo 0.20 or newer. The plugin runs on macOS,
Linux and Windows. macOS has been tested here; on Windows the plugin uses `%LOCALAPPDATA%`,
`%APPDATA%`, `%USERPROFILE%` paths and a Node size walker instead of `du`. The scan and cleanup tests
run on Windows in CI, but the screen itself has not been tried on a Windows host yet. The plugin scans the host whose daemon runs it; with several hosts, use the
host picker in the screen header.

## Development

```bash
npm install
npm run typecheck
paseo plugin install /absolute/path/to/clean-my-paseo
paseo plugin ls
paseo plugin reload machine-cleaner   # after source edits
paseo plugin logs machine-cleaner     # when something fails
```

`paseo-plugin.json` declares `>=0.20.0`; raise it if a newer SDK API is used. The plugin has no
build step: Paseo compiles the two entries itself.

## Other plugins by dutchakdev

- [Account Switcher](https://paseo.sh/plugins/dutchakdev/account-switcher) ([source](https://github.com/dutchakdev/paseo-plugin-account-switcher)): several Claude and ChatGPT/Codex subscription accounts in Paseo, with an account per agent, switching of an existing chat, and every account's limits.
- [Machine Status](https://paseo.sh/plugins/dutchakdev/machine-status) ([source](https://github.com/dutchakdev/paseo-plugin-machine-status)): load, memory, disk, the ports and processes your agents started, and Docker on the daemon's Mac, with dev-cache cleanup and confirmed process stops.
- [Mermaid](https://paseo.sh/plugins/dutchakdev/mermaid) ([source](https://github.com/dutchakdev/paseo-plugin-mermaid)): draws Mermaid flowcharts and sequence diagrams from chat messages and `.mmd` files, on desktop and mobile.
- [secure-input](https://paseo.sh/plugins/dutchakdev/secure-input) ([source](https://github.com/dutchakdev/paseo-plugin-secure-input)): agents ask you for secrets through a form, and each value lands in a short-lived file the agent moves without reading it.

## License

MIT, see [LICENSE](LICENSE).
