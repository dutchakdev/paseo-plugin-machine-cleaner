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

Versions follow semantic versioning. A user-visible change adds an entry under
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

### npm publishing

The workflow publishes through npm trusted publishing (OIDC): the repository holds no npm token,
and every release carries a provenance statement. Two settings make this work, and both are in
place since 1.1.0:

- **GitHub:** the `npm` environment accepts deployments from `v*` tags only.
- **npm:** the package trusts `dutchakdev/paseo-plugin-machine-cleaner`, workflow `release.yml`,
  environment `npm`, and allows direct `npm publish`.

If a release fails at **Publish to npm** with an authentication error, check the npm side first.
Renaming the workflow file or the environment breaks the trust, and so does a configuration that
allows only staged publishing. To set it again (npm 11.15 or newer, with two-factor
authentication; with a passkey, run it in a regular terminal so npm can open the browser):

```sh
npx -y npm@latest trust github paseo-plugin-machine-cleaner \
  --repo dutchakdev/paseo-plugin-machine-cleaner --file release.yml --env npm --allow-publish
```

A new trust configuration expires if nothing publishes through it within two days, so set it right
before pushing a tag. To retry a failed release, re-run all of its jobs, not only the failed ones: a fresh
**Verify and pack** sees a version npm already has, skips publishing and only finishes the GitHub
release.

The Paseo plugin registry pins the npm release; see `SUBMISSION.md`. Its bump workflow proposes
each new npm version automatically.

## Paseo compatibility

The daily [compatibility workflow](.github/workflows/paseo-compat.yml) tests npm's stable Paseo release on macOS and Linux. It checks both manifest ranges, runs type checks and tests with that SDK, then starts an isolated loopback daemon and waits for the plugin to load. For a local run use a disposable checkout. Run `npm ci --ignore-scripts`, `npm run build --if-present`, then `node scripts/paseo-compat.mjs`. This replaces the checkout's installed SDK without changing the lockfile.
