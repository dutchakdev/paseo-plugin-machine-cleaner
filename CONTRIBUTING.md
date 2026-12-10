# Contributing

Machine Cleaner is a TypeScript plugin for Paseo 0.20.0 and newer. It has a React Native client and
a Node.js daemon component that inspects the machine the daemon runs on.

## Development

Use Node.js 22.12.0 or newer and npm. From the repository root:

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm run check        # typecheck, then the test suite
npm run release      # release helper; run without arguments for usage
```

Paseo compiles TypeScript itself, so the plugin has no build step. The CI workflows run typecheck
and tests on macOS, Linux and Windows, and check the npm tarball before a release.

Keep the Paseo SDK development dependencies pinned to the oldest version the manifest accepts
(`0.20.0`), so typechecking proves the plugin uses only that API. Do not import
`@getpaseo/client` or `@getpaseo/protocol` from client or server code, even for types: they are
development dependencies and are absent from an npm installation. Declare the small structural
interface the server needs in `server/options.ts` (`CleanerPaseo`) instead.

## Code layout

- `client/` — the screen, the background scan store, and settings UI. React Native only; take every
  color from `theme.colors`.
- `server/` — scanning and cleanup. Filesystem, Git, and process commands stay here, behind Zod RPC
  contracts. Never run a shell string; use `execFile` with fixed arguments (`run` in `fs.ts`).

  | File             | Holds                                                                       |
  | ---------------- | --------------------------------------------------------------------------- |
  | `scan.ts`        | `performScan`, group building and size measurement: the scan entry points  |
  | `projects.ts`    | Orphaned worktrees, broken workspaces and leftover branches                 |
  | `home.ts`        | Logs, config backups, plugin staging and detached plugin copies             |
  | `caches.ts`      | Developer and app cache definitions and discovery                           |
  | `large-files.ts` | The bounded large-file walk                                                 |
  | `git.ts`         | Worktree inspection and the worktree risk rule                              |
  | `clean.ts`       | Removal of one item, its guards and the per-host queue                      |
  | `trash.ts`       | Moving large files to the platform Trash                                    |
  | `fs.ts`          | Process runner, path guards, folder sizes and other filesystem helpers      |
  | `options.ts`     | Scan options, settings mapping, `PASEO_HOME` and the SDK slice              |
  | `facts.ts`       | Row fact and timestamp helpers                                              |
- `shared/` — Zod contracts and plain formatting helpers used by both runtimes.
- `assets/` — the catalog icon and screenshots. `design/` holds the sources and regeneration notes.

## Safety

A change to cleanup behavior needs a test for the refusal path, not only the happy path. In
particular:

- unreadable Git status must not be treated as clean;
- an incomplete workspace or agent list must skip orphan worktree detection;
- a refused `git worktree remove` must not fall back to recursive deletion;
- a changed risk between scan and confirmation must skip the item;
- exclusions must protect both descendants and parent folders.

## Changelog and releases

Versions follow semantic versioning. A pull request with a user-visible change adds an entry under
`## Unreleased` at the top of `CHANGELOG.md` in the `Added`, `Changed`, `Fixed` or `Removed` group.
The release notes are that section, so write for people who run the plugin.

To cut a release from an up-to-date `main`:

```sh
node scripts/release.mjs prepare minor   # patch, major, premajor, preminor, prepatch, prerelease, or 1.2.3-beta.1
npm run check
```

`prepare` dates the Unreleased section, updates `package.json` and the lockfile, and prints the
commit, push and tag commands. Pushing the `v` tag starts the Release workflow, which verifies the
tag, changelog and npm state, packs the package, checks the tarball, publishes to npm with
provenance, and creates the GitHub release.

The npm trusted publisher must name the `npm` GitHub environment and allow `v*` tags in the
repository settings. The registry pins the published artifact or a Git commit; a Git listing can be
prepared without an npm release.
