# Snipe Windows Client Workspace

This repository contains the Windows client and its test/release automation.
The related backend, admin, and canonical PWA repository is
`C:\Dev\Snipe\server` on Windows.

## Worktree safety

The original `C:\Dev\Snipe\client` checkout may contain user changes and large
runtime artifacts. Never reset, clean, overwrite, or publish from a dirty
checkout. Use an existing clean worktree or create a task-specific worktree,
and review only the paths relevant to the task.

When a change affects API requests, authentication, WebSockets, manifests, or
update behavior, inspect the server contract and keep server/client commits in
separate pull requests.

## Development versus publication

Coding, tests, commits, pull requests, merges, and ordinary builds do not
authorize publication to users. `main` may contain unreleased changes, and the
package version may remain at the current public version during development.

- `Собери тестовую Windows-версию` permits
  `publish-update.cmd test`, which builds locally and must not deploy an update.
- Publish only on the owner's direct request to publish Windows now, with the
  version named. If the version is missing, run `publish-update.cmd release
  --plan`, name the proposed version and ask. Then run
  `publish-update.cmd release X.Y.Z --yes`.
- Requests such as implement, fix, test, build, prepare, merge, or continue, and
  questions about readiness, do not authorize a release, version bump, signing,
  or upload.
- Use `--critical` and `--skip-e2e` only when the owner asks for them.

Release only from a reviewed, clean, synchronized `main`. The release version
must be newer than the public manifest and must match reviewed package metadata.
The canonical server destination is
`/home/ubuntu/snipe-shared/data/updates/downloads/v2`. Always verify the public
manifest and installer after publication.

The publisher builds and checks on the owner's PC; GitHub only signs and deploys
that exact installer. Do not dispatch the old hosted-build workflow unless the
owner asks. Details and recovery: `pc-build-v2/docs/RELEASE_RUNBOOK.md`.

## Verification

Run checks affected by the change from `pc-build-v2`:

- `npm run lint`
- `npm run typecheck`
- `npm test`
- `npm run test:shell`
- `npm run test:python`
- `npm run audit:release`
- `npm run build:app`

Use `npm run test:e2e:windows` or a real Windows launch/upgrade check when the
change affects desktop integration, installation, capture, or update behavior.
Do not claim those checks passed when the required Windows desktop is
unavailable.

## Secrets and generated files

Never commit or print GitHub tokens, signing keys, publisher config, `.env`
files, installers, portable runtimes, caches, logs, or generated build output.
Do not stage unrelated modifications from the original checkout.

## Command output

Keep long logs out of the conversation. Report the result and exit status; on
failure, show only the relevant fragment. Never commit logs.
