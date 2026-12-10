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

### One-time npm setup

The workflow publishes with npm trusted publishing (OIDC), so the repository holds no npm token.
The GitHub side is done: the `npm` environment accepts deployments from `v*` tags only. npm can
attach a trusted publisher only to a package that already exists, so the first version goes up by
hand:

```mermaid
flowchart LR
  A[npm login] --> B[Publish v1.0.0 by hand] --> C[npm trust github] --> D[Push the next v tag within 2 days]
```

1. Log in with an account that has two-factor authentication: `npm login`.
2. Publish 1.0.0 from its commit (`2470c7f`), then tag it. Do not push the tag first: the workflow
   would find the version missing on npm and fail to publish without a trusted publisher.

   ```sh
   git worktree add --detach /tmp/mc-1.0.0 2470c7f
   (cd /tmp/mc-1.0.0 && npm publish --access public)
   git worktree remove /tmp/mc-1.0.0
   git tag -a v1.0.0 2470c7f -m v1.0.0 && git push origin v1.0.0
   ```

3. Add the trusted publisher (needs npm 11.15 or newer). `--allow-publish` is required: new
   configurations otherwise allow only `npm stage publish`, and the workflow runs `npm publish`.

   ```sh
   npx -y npm@latest trust github paseo-plugin-machine-cleaner \
     --repo dutchakdev/paseo-plugin-machine-cleaner --file release.yml --env npm --allow-publish
   ```

4. Cut the next release within two days. A trusted publisher that has not published within two
   days of its creation expires and has to be added again.

Pushing `v1.0.0` after the manual publish is safe: the workflow sees the version on npm, skips
publishing and only creates the GitHub release. The registry pins the published artifact or a Git commit; a Git listing can be
prepared without an npm release.
