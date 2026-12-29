# CR Tools V2 Release Runbook

## Local Windows Publisher

The normal Windows entry point is `client\publish-update.cmd` (also available
inside `pc-build-v2`). It uses Windows Python, Node.js 22, PowerShell 7, Git for
Windows, 64-bit 7-Zip and GitHub CLI. Authenticate once with `gh auth login`; it uses the
Windows credential store and does not require a copied publisher token file.

The publisher uses the installed x64 `7z.exe` through electron-builder's supported
`ELECTRON_BUILDER_7ZIP_PATH` override. It verifies the executable's PE architecture;
the v26 bundled toolset incorrectly supplies an x86 compressor for x64 Windows and
can crash while creating the installer. No dependency or tool cache is patched.

```powershell
C:\Dev\Snipe\client\publish-update.cmd test
C:\Dev\Snipe\client\publish-update.cmd release --plan
C:\Dev\Snipe\client\publish-update.cmd release
C:\Dev\Snipe\client\publish-update.cmd release 0.1.22 --yes
```

`test` checks and builds the installer on this PC, keeps the current development
version, and never commits, uploads, signs or publishes. It runs lint, TypeScript,
Vitest, publisher tests, Python tests, the dependency audit, runtime validation,
unpacked packaging, the packaged Windows smoke, and the final NSIS build. It then
checks the installer and packaged version and saves the installer under
`pc-build-v2/published/<version>/local-<uuid>/`. It does not run the NSIS fixture
installation on the owner's PC, which would alter their existing app registration.
Manually verify an upgrade using the app or a disposable Windows user/VM.
Packaged smoke teardown allows bounded Windows file-deletion retries for
Chromium profile handles released after application shutdown; native-window,
clean-exit and IPC assertions remain mandatory.
The native-window clean-exit smoke seeds only its isolated profile with
`closeToTray: false`: the rewrite intentionally hides a closed window in the tray
by default instead of quitting.

The in-app install handoff uses `resources/installer-helper.exe`, compiled locally
with the Windows .NET Framework compiler during `build:app` and shipped as an
external resource. It verifies the installer SHA-512 under a read lock, acknowledges
readiness, survives Electron shutdown, and starts NSIS with
`/S --updated --force-run`. NSIS updates the existing installation and launches it
after success. Later diagnostics persist beside the downloaded installer as
`<installer>.install.log`. Cancellation kills the helper before installation.

Windows Vitest tests exercise the complete handoff after an actual Electron parent
exits, cancellation, hash rejection, and diagnostics after an installer failure.
Checking only the readiness marker misses the old PowerShell helper's shutdown
failure. Versions 0.1.21 and 0.1.22 using that helper require one manual launch of a
verified newer installer to receive this fix; repeated downloads cannot repair the
already installed updater. The packaged smoke also requires the helper resource.

`release` requires reviewed code on clean `main`, synchronized with a fresh fetch
of `origin/main`. Commit/review/merge development changes before invoking it; the
publisher refuses to pick up arbitrary unsaved files. It reads the public manifest,
selects the next patch version (or reuses a newer unpublished package version), and
asks for `PUBLISH` unless `--yes` was explicitly supplied. `--plan`/`--dry-run`
only checks the source and reports the selection; it does not build or publish.

The publisher creates an isolated local release worktree, updates package metadata,
and runs the same Windows checks and NSIS build there. After success it creates
the release metadata commit, pushes without force, and advances the original clean
`main` by fast-forward. Source changes during the build stop publication. An
installer receipt records the exact source SHA, Windows platform, checks, size and
SHA-512; the runtime inventory has a separate SHA-512.

The installer is already complete before anything is uploaded. A temporary GitHub
**draft** transports that exact file to `pc-build-v2-local-publish.yml`, which runs
only on Linux to validate the receipt, sign the manifest using existing secrets,
and promote the update on the existing server. It has no Windows runner, npm
installation, compilation or packaging job. The source SHA, draft target and
receipt must all match the dispatched commit. The workflow verifies public files;
the local publisher also downloads and hashes the public installer before deleting
the temporary draft. Installed clients see the same signed schema-v1 update channel.

If publication fails after upload, keep the local files and draft. Re-run only
failed GitHub jobs, then run `publish-update.cmd resume <run-id>` from the same
checkout to verify the exact saved build and remove its temporary transport. Do
not create a different build with the same version. Failure output includes the
stage and local log path; successful logs are removed.

The signing-only workflow must be merged to `main` once before the first local
publication. It uses the same repository secrets as the existing publisher. The legacy Bash publisher below remains available for
the old hosted-build process; it is not the local Windows entry point.

## Trust Model

### Build-tool audit assessment (2026-10-03)

`npm run audit:release` requires zero production dependency findings. High and
critical findings in development tools also block release unless individually
reviewed. GHSA-ch52-4w7c-c8xp has no patched npm release as of this assessment:
https://github.com/advisories/GHSA-ch52-4w7c-c8xp.

Its shared HTTP response-cache scenario does not occur in this app: the package
is absent from production dependencies; Electron's Got downloader leaves HTTP
response caching disabled by default; builder caches store downloaded artifacts,
not responses shared across user sessions. The reviewed exception applies only
to that advisory and a lockfile-pinned `http-cache-semantics` 4.2.0 marked `dev`.
It is printed explicitly in release logs. Production use, another leaf version,
another advisory or incomplete audit data still stops publication. Re-review this
assessment when upstream publishes a fix or the downloader/cache setup changes.

The 2026-10-11 test build updates the lockfile's dev-only `source-map-js` from
1.2.1 to patched 1.2.2 for GHSA-68fv-2mgg-jv7q:
https://github.com/advisories/GHSA-68fv-2mgg-jv7q.
This fixes the audit blocker without adding an advisory exception or changing
the application version.

CR Tools V2 is Windows-only and intentionally has no Authenticode certificate. Every fresh
installer or update can therefore trigger an unavoidable Windows SmartScreen "Unknown
publisher" warning. The Ed25519 manifest signature authenticates update metadata and the
installer SHA-512; it is not Authenticode and does not establish a Windows publisher.

The updater trusts only:

- manifest: `https://updates.crtools.xyz/downloads/v2/manifest.json`
- artifact: `https://updates.crtools.xyz/downloads/v2/CR_Tools_V2_Setup_<x.y.z>.exe`
- public key: `resources/update-public-key.pem`
- SHA-256 SPKI fingerprint: `8be2a82e869112c3d67de63f0f60ee0d6beb057eb9b160d8effad92098a60b0d`

The release private key must never enter the repository, an artifact, a command argument,
or logs. It belongs in the GitHub Actions secret
`CR_TOOLS_V2_UPDATE_PRIVATE_KEY_B64`. During initial provisioning, the only local transfer
copy may be kept at `~/.config/cr-tools-v2/update-signing-private.pem` with mode `600`; it
must be securely deleted after the secret is registered. Do not print the decoded secret
while transferring it.

## Required Secrets

- `CR_TOOLS_V2_UPDATE_PRIVATE_KEY_B64`: base64 of the Ed25519 private PEM
- `SERVER_HOST`: deployment host
- `SERVER_USER`: deployment SSH user
- `SSH_PRIVATE_KEY`: base64-encoded deployment private key
- `SERVER_KNOWN_HOSTS`: required pinned known-hosts line(s)

The workflow fails closed when `SERVER_KNOWN_HOSTS` is absent. Obtain and verify the host key
through an independent administrative channel before the first deployment.

## Private Repository

The workflows need nothing that a private repository on GitHub Free lacks. They name no
Environment: on Free it exists only for public repositories. The five values above are repository
Actions secrets; the workflow and the server promoter both enforce `main`.

- Actions minutes are paid from the monthly $12 of the Free plan. One publication takes two short
  Linux jobs, about two cents. The hosted `pc-build-v2-release.yml` also uses a Windows runner.
- Actions artifacts share 500 MB. The publication keeps only the signed manifests there; the
  installer travels in a draft release, which is not an Actions artifact.
- Clients never contact GitHub. They read the manifest and installer from the update server.
- The publisher needs `gh auth login` by the owner: draft releases, workflow runs and secret names
  of a private repository are closed to everybody else.

## Update Addresses

| Channel | Address                                 | Who reads it                    |
| ------- | --------------------------------------- | ------------------------------- |
| release | `updates.crtools.xyz/downloads/v2`      | versions that use crtools.xyz   |
| legacy  | `updates.artcsworld.xyz/downloads/v2`   | installed versions up to 0.1.35 |
| test    | `updates.crtools.xyz/downloads/v2-test` | only "CR Tools V2 Test"         |

`release` publishes one installer with two signed manifests, first to the new address and then to
the old one. The manifest time comes from the build receipt, so re-running a failed job signs
identical files.

### Interrupted Publication

Use "Re-run failed jobs" on the same workflow run, then `publish-update.cmd resume <run id>`. The
new address may already be live while the old one is not: the re-run finds its own manifest and
installer there, changes nothing, and finishes the old address. This also works for the first
publication, which runs with bootstrap. Another file under the same version, an older version, and
bootstrap over another version are still refused.

### Ending Publication To The Old Address

`scripts/update-addresses.json` on `main` decides, `{ "oldDomain": "on" }` or `"off"`. Only the owner
changes it, by command; dates and failures never do.

```powershell
publish-update.cmd old-domain
publish-update.cmd old-domain off --plan
publish-update.cmd old-domain off --yes
publish-update.cmd old-domain on --yes
```

The first shows the setting. `off` first checks that both addresses serve the same last release, so
0.1.x versions can still get it, then commits the setting and pushes `main`. `on` returns it the same
way. After `off` neither the publisher nor the workflow contacts the old address.

- Run `off` before the old address is switched off on the server, while it still answers.
- With `on`, an old address that does not answer, returns an error or has no manifest stops the
  release before the build. It is a failure, not a finished move.
- From 24.01.2027 the domain is not ours. With `on` the release stops and asks for `off`, which then
  skips the check of the old address. `on` is refused, and the delivery script refuses that address
  in every mode, including re-runs of old jobs.

Publishing does not offer Windows to new people. The site, the bot and the Mini App show it only
with `SNIPE_WINDOWS_PUBLIC=1` in the server API environment.

## Test Channel

`publish-update.cmd channel-test X.Y.Z` runs the whole path (local build, draft, signing in GitHub
Actions, SSH delivery, anonymous download) for "CR Tools V2 Test": another app id, name, data folder
and update address, so it installs beside the real program. It commits nothing to `main`. The server
needs the `v2-test` directory and gateway route first (`ops/gateway/README.md` in the server
repository). Publish two versions, install the first and let it update to the second.

Without GitHub and a server, on this PC:

```powershell
node scripts/build-test-channel.mjs --version 9.0.1 --origin http://127.0.0.1 --public-key <pem>
node scripts/tests/rehearse-update.mjs --from <9.0.1.exe> --to <9.0.2.exe> --public-key <pem>
```

The rehearsal runs the workflow's own scripts against a local folder with a throw-away key, then
installs, updates and removes "CR Tools V2 Test". It needs port 80 free on 127.0.0.1.

## Static Route And Upgrade Fixture

`https://updates.crtools.xyz/downloads/v2/` is a static, read-only mapping to
`/var/lib/crtools-updates/downloads/v2/`, served by the crtools.xyz gateway (`ops/gateway` in the
server repository). `SERVER_USER` must own that directory: before the first publication change its
owner from root, otherwise the upload step fails. That first publication has no public manifest, so
the publisher requests bootstrap by itself.
The deployment script enforces directory mode `0755`, installer/manifest mode `0644`, and keeps
its lock, high-water record, and prepared manifest non-public.

A published release keeps the 3 newest installers, the one the manifest names, and the 0.1.18
fixture if it is present; `promote-update.sh` removes the rest after the manifest commits.

The install-over-existing gate in the hosted `pc-build-v2-release.yml` downloads a pinned fixture
from `https://updates.crtools.xyz/downloads/v2/CR_Tools_V2_Setup_0.1.18.exe`, then verifies the
exact 159201176-byte size and SHA-512 in `Test-InstallerUpgrade.ps1`. That fixture is no longer on
the server (404, checked 01.11.2026), so this gate fails and that workflow cannot deploy until it
is pinned to another installer. The one-command publisher below does not use it. GitHub is not
permanent release storage. Every workflow artifact has one-day retention and exists only to pass
files between jobs and return the just-built installer to the publisher.

## One-command Publisher

Run from `pc-build-v2`:

```bash
./publish-update.sh
```

The default interactive choice is `release`. The publisher checks the public manifest and either
reuses an unpublished package version or offers patch/minor/major. It runs all local gates, stages
only the V2 allowlist, commits, pushes `main` without placing the token in the remote URL, dispatches
the correlated workflow, waits, verifies the result, and downloads the installer locally.
Explicit forms are:

```bash
./publish-update.sh test 0.2.0
./publish-update.sh release 0.2.0
./publish-update.sh release 0.2.0 --critical
./publish-update.sh release --plan
```

The publisher enables first-release bootstrap automatically when the public manifest is absent.
The server permits it only when `manifest.json`, the durable `.high-water.v1.json`, and artifacts
other than the exact pinned `0.1.18` fixture are absent. Bootstrap cannot reset release history.

`test` performs the same selective validation, commit, and push but dispatches with deployment
disabled. It waits for the UUID-correlated run and downloads the installer into
`pc-build-v2/published/<version>/run-<id>/`. It never reads signing or deployment secrets and does
not publish an update. The hosted runner's GUI observation is diagnostic in this mode: a failure
does not block the installer artifact, but the publisher prints a mandatory manual Windows launch
warning. The same rule applies to the hosted install-over-existing check.

`release` verifies all required repository secret names, requires the literal `PUBLISH`
confirmation, makes the selective release commit, verifies the pushed SHA, signs and deploys,
verifies the remote hash and public HTTPS files with bounded retries, then downloads the released
installer locally. Unlike `test`, a packaged GUI or install-over-existing failure blocks release.

The publisher never reads `pc-build/.env`. On the first interactive run it securely prompts for a
fine-grained token and can store it with mode `600`. Alternatively, authenticate with
`GH_TOKEN`/`GITHUB_TOKEN`, or create `~/.config/cr-tools-v2/publisher.env` containing only:

```text
GH_TOKEN=github_pat_...
```

Set the file mode to `600`. The token needs `Contents` read/write, `Actions` read/write, and
`Secrets` read access. The GitHub API exposes only secret metadata and names during preflight,
never secret values. Git push uses a temporary askpass helper; the token is not placed in the git
remote URL or a command argument.

## Release

1. Change the V2 code, then run `./publish-update.sh`. Review the selected mode/version and type
   `PUBLISH`; the publisher handles package metadata, gates, selective commit, and push.
2. Alternatively, manually dispatch `CR Tools V2 Windows release` from
   `main` with that version, a unique lowercase UUID `correlation_id`, the critical flag,
   `deploy=true`, and normally `bootstrap=false`.
3. The workflow uses Node 22 and `npm ci`, then gates lint, typecheck, Vitest, Python tests,
   shell promotion tests, production npm dependencies plus an explicit dev-advisory allowlist,
   portable Python runtime validation, unpacked NSIS build, packaged Electron security smoke,
   unsigned installer build, and a silent NSIS install-over-existing check from the pinned 0.1.18
   artifact into a path containing spaces. The target installer receives no `/D` override, so the
   test verifies real existing-install discovery. The fresh production job then signs and
   self-verifies the schema v1 manifest.
4. Confirm the artifact is exactly `CR_Tools_V2_Setup_<version>.exe`. GitHub copies expire after
   one day; durable installer and manifest files remain on the existing update server.
5. Deployment uploads UUID-suffixed staging files. Under a server-side lock, it validates the
   complete strict schema-v1 shape, installer size/hash, complete manifest digest, current manifest,
   and durable high-water state. It first moves only the immutable installer into place. The
   workflow downloads that public URL and verifies SHA-512 before a second locked phase renames
   `manifest.json` and advances `.high-water.v1.json`. Same-version conflicting content and
   non-monotonic versions are refused; retrying identical content is a no-op.

Final public manifest verification runs in the separate `verify-production` job using the exact
installer and signed-manifest artifacts from the same workflow run. If only that job fails because
of a transient network/cache issue, use GitHub's **Re-run failed jobs** action; do not dispatch a
new same-version build. The promoter retains a commit-intent manifest until manifest and high-water
state agree, so an interrupted commit can complete safely on retry.

The workflow cannot deploy if an earlier test/build/signing step fails. Production is code-gated
to `main`. The workflow verifies that production
input matches the package version committed by the publisher. The workflow itself does not create
a GitHub release or source commit.

## Verification

After deployment, verify without logging the manifest signature:

1. Download the installer and manifest over HTTPS from their fixed public URLs.
2. Confirm filename and byte size match `artifact.fileName` and `artifact.size`.
3. Compute SHA-512 and compare its base64 value to `artifact.sha512`.
4. Verify the canonical payload's Ed25519 signature against the checked public key using the
   release tooling or updater tests.
5. Install on a clean Windows VM, acknowledge the expected unsigned-publisher warning, and
   run the auth-window Playwright smoke plus a manual unauthenticated update check. Also verify an
   install over the currently supported production build on a real Windows desktop.

## Manifest Compatibility And Replay Limits

Release 0.1.18 strictly accepts only the current schema version 1 shape. Do not add fields to that
shape or publish a different schema for the first next release. New clients persist the highest
version and complete manifest digest only after the artifact has downloaded and passed its trusted
size and SHA-512 checks. Deployment independently enforces a durable monotonic server state. This
does not prevent an old signed manifest replay to a fresh client, a
client whose local state was reset, or a 0.1.18 client that has not yet updated.

Full signed expiry and global sequence protection require schema v2. Stage that migration by first
shipping, through an unchanged schema v1 manifest, a transition client that can accept both v1 and
v2. Continue publishing v1 until the supported client population has moved to the transition
client; only then may the server switch to a signed v2 expiry/sequence contract.

## Rollback

Old versioned installers remain in the server directory. The release workflow intentionally does
not support rollback because promotion is monotonic. For an emergency service rollback, an
administrator must follow a separately approved server procedure and understand that clients at a
higher installed version, or clients that persisted a higher trusted manifest, will reject the old
release. Distribute a retained installer manually if an actual downgrade is required.

If a signed release is bad, restore service by publishing known-good code as a strictly higher
version. Do not delete the high-water record, reuse a version with different content, or remove the
manifest to force bootstrap.

Do not overwrite or delete the previous installer until the replacement has passed clean-install
and updater checks.

## Key Rotation

The current client, manifest generator, and schema-v1 contract support exactly one public key and
cannot safely execute an in-band key rotation. Do not replace the checked public key or production
private-key secret independently. First implement and test a transition client that accepts both
old and new keys while its manifest is still signed by the old key; only after that client is
deployed and adopted may signing move to the new key. The generator must separately support the
old release-signing key and both embedded transition keys before this procedure is attempted.

If the old private key is compromised, stop publishing, remove `manifest.json` from service,
ship a clean installer through an independently authenticated channel, and do not claim that
clients with only the old embedded key can trust an in-band rotation.
