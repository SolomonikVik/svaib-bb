# npm publication

The public package is `bb-plugin-svaib-workplace` on npmjs.com. Users paste `npm:bb-plugin-svaib-workplace` without a version or dist-tag into BB's **Install from source** dialog. BB selects the newest version compatible with its own runtime.

## Automated releases

The compatibility preflight selects the latest stable patch of the current BB Desktop minor line and two preceding lines, starting with `0.48.1`. It resolves the exact SDK from each official BB tag and checks the source manifest against the whole window. Source tags with `npmMatrix: true` in `bb-compatibility.json` use the matrix. Matrix tags without `npmEngineRanges: "minimums"` still declare an exact engine pair per variant. Tags before the matrix retain their single-package route.

### Versions and artifacts

The local source manifest sets the base version. The Git export preserves it, and the Git tag must match it. One release reserves three consecutive stable npm patch numbers, even if fewer variants are built. For example, source version `0.14.0` and tag `v0.14.0` reserve npm versions `0.14.0–0.14.2`. Targets use them in ascending BB order. The next patch release starts at `v0.14.3` or later. Planning and publication reject overlapping Git tags. Choose the base tag above the highest published stable npm version. Each variant contains its source Git tag, commit, and BB/SDK pair in `npm-release.json`.

CI builds the variants in parallel on Linux with the exact BB builder and SDK dependency for each target. The lockfile is updated only in the build copy. In new releases, `engines.bb` declares the target as a minimum with no upper bound. `engines.bbPluginSdk` declares the exact build SDK as the minimum and excludes subsequent SDK majors. For example, the BB 0.51.0 variant declares `>=0.51.0` and `>=0.6.216 <1.0.0`. The build metadata still records the exact BB and SDK versions.

The ascending variant versions let unversioned installs pick the intended prebuilt package on each matrix target. Outside the matrix, an eligible package can load on a newer BB, but this is not a no-build or compatibility guarantee. With SDK 0.x, a mismatch makes BB rebuild the server bundle from source. If the build toolchain or plugin APIs do not work there, ship a new tested variant. There is no separate npm archive per OS, and generated files do not go into Git.

### Verification and publication

A clean BB instance installs the package by its unversioned address against a local test registry that advertises the full version set and the actual engine ranges. It also installs a synthetic predecessor with ready bundles for the same SDK and exercises BB's native update to the candidate. CI checks the chosen archive, frontend and host RPC, and verifies that a non-default setting survives update and restart. The smoke test rejects server fallback to source and build-toolchain downloads on every target. A separate consumer on Node 22.23.4 installs without Git or lifecycle scripts and verifies the variant engine ranges, exact SDK dependency and bundle metadata, the bundled View component, and the absence of the old Harness payload, esbuild and platform executables.

The publisher starts only after all targets pass. Before the first upload it checks all tarball SHA-256 receipts, existing npm versions and publication order. Identical published variants are skipped. A conflicting archive, a newer stable version outside the set, or a gap before an already visible variant stops publication before any write. CI uploads missing versions in order without waiting between uploads, then checks all registry hashes in parallel. If npm has accepted an upload but not made it visible, wait for the registry and rerun only the failed publish job using the original artifacts. Do not rebuild the same partially published tag. The compatibility report and individual `npm-<version>` artifacts are retained in Actions for 30 days.

For a build-only run, use **Actions → Publish npm package → Run workflow** on `main`, enter the source tag and leave `publish` off. Pushing a stable source tag triggers the publishing path. After publication, check a fresh unversioned install against public npm. The CI install/restart test does not replace approval of the changed user flow on target platforms.

## One-time npm setup

1. Create and verify an npmjs.com account and enable 2FA. Registration, password,
   and accepting npm's terms belong to the account owner.
2. The first publication, `0.5.5`, used a one-time bootstrap token. It created
   the package under the npm account `svaib`. That secret has been removed from
   GitHub, and the workflow no longer has a token fallback. Revoke the original
   `bb-plugin-bootstrap` token in npm's account settings as well.
3. npm may show a temporary
   `0.0.0-stage` placeholder while processing a direct publication; that alone
   does not mean owner approval is required. Ask for approval only if the actual
   staged-publish response or authenticated staged-package list confirms it.
   An accepted upload is not yet a publicly downloadable release.
4. In the package's npm **Settings → Trusted publishing**, select GitHub
   Actions: owner `SolomonikVik`, repository `svaib-bb`, workflow filename
   `publish-npm.yml`, no environment. Allow direct `npm publish`.
5. Run **Publish npm package** on `main` with `check_oidc` on (and `publish`
   off). This checks GitHub-to-npm OIDC token exchange for this exact workflow
   without building or publishing. Credential values are kept only in process
   memory and never logged or persisted. This verifies authentication; it is
   not a completed package publication. Later tag releases use OIDC. Complete
   the first actual OIDC publication within npm's configuration expiry window
   (currently two days); a credential-only probe must not be assumed to meet
   that requirement.

GitHub Actions builds the package for every release. No local agent build is
part of the publishing procedure. GitHub Packages is not the download registry:
it would require users to configure registry authentication even for public
npm packages.

The source of these workflow/tooling files is the private workspace's
`dev/bb-workplace/distribution/`. Its canonical Git exporter includes them in
each public plugin export so a subsequent release does not remove CI.
