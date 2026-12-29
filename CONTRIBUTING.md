# Contributing

Contributions are welcome. For questions or suggestions, open an issue.

Read [ARCHITECTURE.md](ARCHITECTURE.md) for the system design. [AGENTS.md](AGENTS.md) holds the rules for the environment, checks, commits, code, tests and documentation; they apply to human contributors too.

## Setup

1. For this fork, synchronize `dev_dxshelley` with upstream and create a feature branch from it as described in [Fork workflow](#fork-workflow). Name feature branches `<type>/<issue>-<description>`, for example `feat/123-add-cache`.
2. Use Node.js 22.14 or later (`.nvmrc`; with nvm, run `nvm use`). CI runs on Node.js 22. Later versions work too, because `better-sqlite3` ships Node-API binaries that do not depend on the Node version.
3. Install dependencies with `npm ci`. Use `npm install` only when you change dependencies on purpose. Use npm 11.19 or later: older npm runs node-gyp for `better-sqlite3` on `npm ci` despite its prebuilt binary ([npm/cli#9837](https://github.com/npm/cli/issues/9837)), which needs Python and a C++ toolchain. Newer npm skips it because `allowScripts` denies it.
4. Install Chromium for the browser tests: `npx playwright install chromium`.

## Before You Push

The hooks that Husky installs check only part of a change. The `pre-commit` hook runs Biome on the staged files through `lint-staged`, and the `commit-msg` hook runs `commitlint`. Run the rest yourself:

```bash
npm run lint
npm run typecheck
npm test
```

End-to-end suites that start the CLI run `dist/index.js` when it exists and the TypeScript sources otherwise (`getCliCommand` in `test/test-helpers.ts`). After changing server code, run `npm run build` or delete `dist/`, so they test your change.

CI (`.github/workflows/ci.yml`) runs lint, typecheck, tests, the build and Docker/Helm checks for amd64 and arm64. It runs on pushes to `main`, `dev_dxshelley`, `feat/**` and `fix/**`, and on pull requests to `main` or `dev_dxshelley`.

## Commit Messages

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/), checked by `commitlint` with the settings in `commitlint.config.js`. See [AGENTS.md](AGENTS.md#git) for the subject rules. Releases are cut with semantic-release, which derives the version from these commit types.

## Pull Requests

Open custom feature pull requests against `dev_dxshelley` and describe what changes and why. Contributions sent to the original repository target its `main` branch.

## Fork workflow

This workflow applies to the DXShelley fork. `origin` points to `DXShelley/docs-mcp-server`; `upstream` points to `arabold/docs-mcp-server`, whose integration branch is `main`.

1. Preserve uncommitted work, fetch upstream, and merge `upstream/main` into `dev_dxshelley`. The integration branch starts from upstream history and holds all custom changes.
2. Create the feature branch from the synchronized `dev_dxshelley` and implement the feature there.
3. Before integration, fetch upstream again and merge it into `dev_dxshelley`. Merge the updated `dev_dxshelley` into the feature branch, resolve conflicts, and pass the checks in [Before You Push](#before-you-push).
4. Merge a validated feature into `dev_dxshelley` and build from that commit. An unfinished feature stays on its feature branch.
5. Custom release tags use `V<upstream-major>.<upstream-minor>.<upstream-patch>.<revision>`, for example `V4.0.0.1`. Increment the revision for the same upstream base and restart it at `1` when that base changes. SemVer fields use the corresponding compatible version, for example `4.0.0-dxshelley.1`. Release records include the upstream version, upstream commit, custom commit, validation results and changes.

The upstream release workflow below targets `main` and the original npm package. Custom branch integration and builds follow the fork workflow; publishing a fork release requires its own configured destination and compatible tag handling.

## Releases

A maintainer cuts a release by running the Release workflow (`.github/workflows/release.yml`). semantic-release works out the version from the commit types, stages the npm package, tags the release, and updates `CHANGELOG.md`; the Docker image is built from the tag.

The workflow signs in to npm with trusted publishing (OIDC), so it holds no npm token. The package's trusted publisher on npmjs.com allows only `npm stage publish`. `@semantic-release/npm` can only run `npm publish`, so it just bumps the version, and `@semantic-release/exec` builds the package and stages it before the release commit and tag are pushed (see `.releaserc.json`). A failed stage stops the release, so the next run tries the same version again. When the release fails after staging but before its tag is pushed, reject the staged version with `npm stage reject <stage-id>` before running it again, since npm does not stage a version twice. When it fails after the tag is pushed, running the release again skips that version: keep the staged version, approve it, and finish the GitHub release and the Docker image by hand. semantic-release 26 needs Node 26, so the release job runs on Node 26. A staged version is not installable until a maintainer approves it with two-factor authentication, on npmjs.com or with:

```sh
npm stage list @arabold/docs-mcp-server
npm stage approve <stage-id>
```

The GitHub release and the Docker image go out when the workflow finishes, before the approval.

GitHub Copilot CLI writes the release notes from the pull requests merged since the last release, following `.github/prompts/release-changelog.prompt.md`. Each pull request becomes one bullet written from its title and commit messages, so those should say what changes for users. Because commit messages are untrusted input, Copilot runs in a job of its own, signed in with that job's `GITHUB_TOKEN`, which can read the code and make Copilot requests but cannot push, tag or publish; `scripts/release/ai-release-notes.mjs` also gives it no tools. The requests are billed to the repository owner's Copilot seat. The release job puts the notes under the version heading. When Copilot fails or returns something other than release notes, the release keeps semantic-release's list of commits and the workflow shows a warning.

`npm run release:notes` previews the notes for the unreleased commits with your local, signed-in `copilot` CLI. `npm run release:notes -- --source` prints what Copilot receives.
