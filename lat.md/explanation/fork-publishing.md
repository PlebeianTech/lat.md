# Publishing

The fork publishes **`@plebeiantech/lat.md`** to public npm and attaches the same tarball to a GitHub Release. It never publishes under the name `lat.md`, which is upstream's.

Upstream's `publish.yml` was replaced wholesale rather than adapted. That file ran on every push to `main` and ended in `publish_if_new .`, targeting `lat.md` on npm — a package this fork does not own, so a fork version bump would have attempted a publish to someone else's package. The replacement refuses to run at all unless the package name is exactly `@plebeiantech/lat.md`.

The three `@lat.md/*` workspace packages are unchanged from upstream and are already on public npm at the versions this fork pins. `pnpm pack` rewrites their `workspace:*` ranges to those real versions.

## Why the package name is scoped

The scope makes a collision impossible.

A global install of this fork and a global install of upstream's `lat.md` are two different packages that can coexist, and the release workflow refuses to run under any other name — so no accident can put a fork build under upstream's.

## Why both a registry and a Release asset

The registry exists so [mise](https://mise.jdx.dev/) can install the CLI, which it otherwise cannot.

`mise use -g npm:lat.md` resolves against public npm and installs **upstream's** build — the one without any of this fork's checks — while the npm backend rejects a tarball URL as an invalid package name, and the `github`/`ubi` backends expect a runnable binary rather than a package needing its `node_modules`. A scope we own is the only path that leaves mise's version resolution intact.

The Release asset stays because it needs no authentication and no registry at all, which keeps a fallback open if the npm account ever lapses. The publish step runs **after** the release is cut, so a bad token or a registry outage can never prevent the artifact that depends on neither.

## Nothing is built at install time

The published package carries a built `dist/` and `templates/`; there is no `postinstall` step and there must not be one.

The package ships only `dist/src` and `templates`, so there would be nothing to build from. Even shipping sources would put Rust, the exact `wasm-bindgen-cli`, a working C linker and a 90 MB weights fetch on every install, and install scripts are widely disabled anyway — pnpm blocks them by default. The WASM engine and the weights arrive as ordinary npm dependencies instead.

## The vendored UI server

`@lat.md/server` is a workspace package upstream depends on but has never published, so the fork vendors its build into the tarball instead of declaring it as a dependency.

Upstream split the UI's Express runtime out into `packages/server` and made it a plain `dependencies` entry. Their own latest release predates the split, so nothing of theirs installs it either — but the fork released first, and `pnpm pack` turned `workspace:*` into a literal `0.1.0` no registry can serve. Every install of `0.12.3-fork.14` failed with a 404, by every route.

The published dependency graph has to be made only of plain registry packages at plain semver ranges, because that is the one shape every installer agrees on. An npm alias or a tarball URL would satisfy npm and pnpm, but mise resolves the graph with a resolver of its own and is a documented install route here. `bundledDependencies` is refused outright by pnpm under the isolated node linker.

So [[scripts/fork-vendor-ui-server.ts]] copies the compiled server into `dist/vendor/lat.md-server` after `tsc`, and rewrites the bare specifier in the emitted output to a relative path. `express`, its only external import, moves up into the fork's own dependencies. `@lat.md/server` stays a workspace `devDependency`, which is all the tests and the typecheck ever needed.

The copy keeps the package's own layout: `dist/` plus its `package.json`. The server reads its version from `../package.json`, and `lat ui build server` pins that version in the artifact it writes. Without the manifest, the command fails with `ENOENT`.

The script walks the whole of `dist/src` rather than naming the single importer, so a second importer needs no edit and a second run finds nothing left to rewrite. An import surviving the rewrite fails the build rather than shipping.

The rewrite touches only import specifiers. The same string is a dependency key in the artifact's `package.json`, and rewriting it there named a relative path as a package. [[tests/fork-vendor-ui-server#Fork Vendor UI Server]] covers both rules.

This is temporary by construction. The day upstream publishes `@lat.md/server`, the script and its call in `build` come out and the workspace dependency alone works again.

## Fork versioning

Starting with 1.0.0, Gliary follows its own semantic version sequence. The CLI and core package share a stable X.Y.Z version and a vX.Y.Z Git tag. We record the upstream Lat revision separately.

Earlier releases used a `-fork.N` suffix. The [[fork-publishing#Publishing#Plugin distribution]] guard now checks `lat --distribution` so the two CLIs can share a version number.

## Release notes

Every release carries notes. The workflow uses `.github/release-notes/vX.Y.Z.md` when that file exists, and derives the section from the commit range since the previous tag when it does not.

Two failure modes are worth avoiding and the fallback avoids both. A release blocked on notes nobody wrote is a release that does not happen; notes that live only in a file someone must remember to update are notes that go stale silently. A derived default is always accurate and never blocking, and prose replaces it whenever prose is worth writing.

The workflow walks the first-parent history with `git describe` to find the previous stable Gliary tag or legacy `-fork.N` tag. Checking out the full history keeps the comparison link intact across upstream merges.

Notes are attached on create **and** on re-run: the workflow calls `gh release edit --notes-file` when the release already exists, so a re-triggered build corrects them rather than leaving the first attempt's text in place.

Releases `fork.1` through `fork.6` were backfilled by hand after the fact.

## Release Workflow

GitHub Actions workflow at `.github/workflows/publish.yml`, triggered by a `v*` tag or manually.

1. **Toolchain setup** — Node 22 + pnpm and a Rust toolchain with the `wasm32-unknown-unknown` target, plus ripgrep so both code-ref scan paths are exercised
2. **Build and tests** — `pnpm install --frozen-lockfile`, `pnpm buildall`, then `pnpm vitest run`
3. **Release guards** — verify the names `@plebeiantech/lat.md` and `@plebeiantech/lat.md-core`, matching stable versions starting at 1.0.0, and a matching `v$VERSION` tag on tag pushes
4. **Packing** — `pnpm pack` for both the main CLI and core
5. **Installability** — the tarball is installed into a prefix outside the repository and run from there, so a package that cannot be installed fails the release instead of reaching npm
6. **GitHub Release** — attach the tarballs to the release for `vX.Y.Z` and replace assets on reruns
7. **npm** — publish core first, then the CLI with `--provenance --access public --tag latest`. Skip versions already published.

The job uses `contents: write` for GitHub Releases and `id-token: write` for npm Trusted Publishing.

## The installability gate

CI and the release workflow both install the packed tarball into a prefix outside the repository and run the CLI from there, because nothing else in either pipeline can tell whether the package installs at all.

A build, a full test run and `pnpm pack` all succeed against the workspace, where every `workspace:*` link resolves locally. The packed tarball is a different artifact: its dependencies are bare versions fetched from the registry. `0.12.3-fork.14` passed every gate that existed and was uninstallable.

Installing in place would find the workspace links again and prove nothing, which is why the prefix sits outside the tree. The check also imports the view server module — the only consumer of the vendored Express runtime, and the one thing `lat --version` leaves unexercised.

## Authenticating the publish

Publishing uses npm **Trusted Publishing** (OIDC): npm mints a short-lived credential from the workflow's `id-token`, so no long-lived secret has to exist in the repository.

It is configured on npmjs.com against this repository and the `publish.yml` workflow filename, and it requires npm 11.5.1 or newer — the workflow upgrades npm before publishing, because the runner's bundled version is older.

A classic `NPM_TOKEN` secret still works as a fallback, and the step accepts either. One trap is worth knowing: a classic *Publish* token fails in CI with `EOTP`, because publishing under 2FA asks for a one-time password no workflow can supply. Only an *Automation* or granular token bypasses that — which is the problem Trusted Publishing removes entirely.

## Provenance and `repository.url`

The publish is signed with `--provenance`, and npm rejects the upload unless `package.json`'s `repository.url` names the repository the workflow ran in.

A fork inherits upstream's URL, so this fails with a `422` naming both URLs until the field is repointed at the fork. Both root and `packages/core/package.json` must name the fork repository. Nothing else validates it, and a local `npm publish` without provenance accepts the stale value happily — the mismatch only surfaces in CI.

Because npm's Trusted Publishing requires a package to exist before it can be configured, new packages cannot generate provenance on their very first release. The workflow detects a first publish and automatically drops the `--provenance` flag, relying on a classic token to create the package so OIDC can be configured for the next build.

## Dist-tags

Both packages publish directly under `latest`. Pin an exact version for reproducible installations. To see the current tags, run

```
npm view @plebeiantech/lat.md dist-tags
```

## Why mise needs settings excludes

Mise requires both release age and trust policy exceptions when installing this fork via its package installer.

Two separate checks affect installations under mise's default installer (aube).

The `minimum_release_age` check quarantines newly published versions, which `minimum_release_age_excludes` waives for `npm:@plebeiantech/lat.md`.

In addition, aube enforces `trustPolicy=no-downgrade`. Because upstream published `@lat.md/embed@0.2.0` with GitHub Actions SLSA provenance but published `@lat.md/embed@0.2.1` manually without attestations, aube flags the dependency as a trust downgrade unless waived via `trust_policy_excludes = ["@lat.md/embed@0.2.1"]` on the tool definition.

## Plugin distribution

The Claude Code plugin is installed from this repository, which is its own marketplace: `.claude-plugin/marketplace.json` lists one plugin with `"source": "./"`.

```
/plugin marketplace add PlebeianTech/lat.md
/plugin install lat-md@lat-md
```

Installed user-scoped, its hooks fire in every project on the machine, and `/plugin update` pulls new versions.

The plugin ships **hooks only** — no `dist/`. A built CLI needs its runtime `node_modules` beside it, which no plugin repository should carry, so [[src/cli/hook.ts]] is reached through a separately installed binary rather than one bundled with the hooks.

`hooks/lat-guard.sh` first looks for a development build under the plugin’s `dist/` directory. Otherwise it accepts `lat` on `PATH` when `lat --distribution` prints `@plebeiantech/lat.md`. For older builds without that flag, it checks for `-fork.N` in the version. This keeps the hooks from silently running upstream Lat without Gliary’s checks.

Older guards require the version suffix, so the 1.0 upgrade also requires a plugin update.

The walk up for a `lat.md/` skips any `lat.md` that holds a `.git`, because a git repository named `lat.md` is a checkout of a project and not a docs directory: without the skip, a session rooted in a parent of this fork treated the whole checkout as docs and `check index --fix` wrote index files across it. The accepted trade-off is that a project whose docs directory is itself a repository or submodule is skipped too. The walk passes over such a repository and keeps going. If a plain `lat.md/` exists further up, the hooks run only against that one. If none does, nothing runs and no `lat init` notice appears, because following the notice would run `init` inside that repository.
