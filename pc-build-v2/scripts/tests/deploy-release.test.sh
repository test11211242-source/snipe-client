#!/usr/bin/env bash
# deploy-release.sh against local folders instead of the server: interrupted publications.

set -Eeuo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/windows-tools.sh"
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"; remove_windows_tools' EXIT

export HOST="$WORK/host" LEGACY_DOWN="$WORK/legacy-down"
mkdir -p "$WORK/stubs" "$HOST"
cat >"$WORK/stubs/ssh" <<'STUB'
#!/usr/bin/env bash
for last; do :; done
last="${last//\/var\/lib/$HOST/var/lib}"
exec bash -c "${last//\/home\/ubuntu/$HOST/home/ubuntu}"
STUB
cat >"$WORK/stubs/scp" <<'STUB'
#!/usr/bin/env bash
for last; do :; done
exec cp -- "${@: -2:1}" "$HOST${last#*:}"
STUB
cat >"$WORK/stubs/curl" <<'STUB'
#!/usr/bin/env bash
for last; do :; done
for argument; do case "$argument" in https://*) url="$argument" ;; esac; done
case "$url" in
  https://updates.crtools.xyz/*) folder="$HOST/var/lib/crtools-updates" ;;
  https://updates.artcsworld.xyz/*)
    [[ ! -e "$LEGACY_DOWN" ]] || exit 22
    folder="$HOST/home/ubuntu/snipe-shared/data/updates"
    ;;
esac
exec cp -- "$folder/downloads/${url#*/downloads/}" "$last"
STUB
printf '#!/usr/bin/env bash\nexit 0\n' >"$WORK/stubs/sleep"
chmod +x "$WORK"/stubs/*
export PATH="$WORK/stubs:$PATH"

RELEASE_DIR="$HOST/var/lib/crtools-updates/downloads/v2"
LEGACY_DIR="$HOST/home/ubuntu/snipe-shared/data/updates/downloads/v2"

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

# One build: the same installer and manifests for every attempt, as in a re-run job.
build() {
  local version="$1" content="$2" channel base
  export RELEASE_VERSION="$version" ARTIFACT_NAME="CR_Tools_V2_Setup_$version.exe"
  export ARTIFACT_PATH="$WORK/$ARTIFACT_NAME"
  printf '%s' "$content" >"$ARTIFACT_PATH"
  ARTIFACT_SHA512_HEX="$(sha512sum "$ARTIFACT_PATH" | cut -d ' ' -f 1)"
  export ARTIFACT_SHA512_HEX
  for channel in release legacy; do
    base='https://updates.crtools.xyz/downloads/v2'
    if [[ "$channel" == legacy ]]; then base='https://updates.artcsworld.xyz/downloads/v2'; fi
    python3 - "$version" "$ARTIFACT_PATH" "$base" "$WORK/$channel.json" <<'PY'
import base64
import hashlib
import json
import sys

version, artifact, base, output = sys.argv[1:]
with open(artifact, 'rb') as source:
    content = source.read()
name = f'CR_Tools_V2_Setup_{version}.exe'
manifest = {
    'schemaVersion': 1, 'channel': 'stable', 'version': version,
    'publishedAt': '2026-12-29T12:00:00.000Z', 'critical': False, 'notes': [],
    'artifact': {'fileName': name, 'size': len(content), 'url': base + '/' + name,
                 'sha512': base64.b64encode(hashlib.sha512(content).digest()).decode()},
    'signature': base64.b64encode(bytes(64)).decode(),
}
with open(output, 'w', encoding='utf-8') as target:
    json.dump(manifest, target)
PY
  done
}

export PUBLICATION_DATE='2027-01-23'
export SERVER_HOST=server.invalid SERVER_USER=nobody VERIFY_DELAY=0
export CORRELATION_ID='29d970c1-fc4f-4bea-a767-8f108d3b8739'
deploy() { bash "$SCRIPT_DIR/../deploy-release.sh" "$1" "$WORK/$1.json" "$2" >"$WORK/output" 2>&1; }
# What the workflow step does for a release that also goes to the old address.
publish() { deploy release "$1" && deploy legacy false; }
live() { cmp -s "$1/manifest.json" "$2"; }

# Installed programs already have a version at the old address; the new address is empty.
build 0.1.35 installed
deploy legacy true || fail "$(<"$WORK/output")"
cp "$WORK/legacy.json" "$WORK/legacy-before.json"

build 1.0.0 first
touch "$LEGACY_DOWN"
if publish true; then fail 'An unreachable old address must fail the publication.'; fi
live "$RELEASE_DIR" "$WORK/release.json" || fail 'The new address must be live.'
live "$LEGACY_DIR" "$WORK/legacy-before.json" || fail 'The old address must be unchanged.'

# The same failure again, then the address is back: the same inputs finish the publication.
if publish true; then fail 'The old address is still unreachable.'; fi
live "$LEGACY_DIR" "$WORK/legacy-before.json" || fail 'The old address must be unchanged.'
rm "$LEGACY_DOWN"
publish true || fail "$(<"$WORK/output")"
live "$RELEASE_DIR" "$WORK/release.json" || fail 'The new address must keep the version.'
live "$LEGACY_DIR" "$WORK/legacy.json" || fail 'The old address must be finished.'
publish true || fail 'A repeated complete publication must change nothing.'
[[ -z "$(find "$HOST" -name '*.new.*' -o -name '.manifest.json.*')" ]] ||
  fail 'Staged files are left on the server.'

cp "$WORK/release.json" "$WORK/release-first.json"
build 1.0.0 replaced
if deploy release true; then fail 'Another file under a published version must fail.'; fi
grep -q 'conflicts with the current release' "$WORK/output" || fail "$(<"$WORK/output")"
build 0.9.0 older
if deploy release true; then fail 'A rollback must fail.'; fi
grep -q 'is older than current' "$WORK/output" || fail "$(<"$WORK/output")"
build 1.1.0 newer
if deploy release true; then fail 'Bootstrap must not publish over another version.'; fi
grep -q 'Bootstrap is not allowed when another version' "$WORK/output" || fail "$(<"$WORK/output")"
live "$RELEASE_DIR" "$WORK/release-first.json" || fail 'A refused publication changed the manifest.'
[[ "$(<"$RELEASE_DIR/CR_Tools_V2_Setup_1.0.0.exe")" == first ]] || fail 'The installer was replaced.'
publish false || fail "$(<"$WORK/output")"

build 1.2.0 last
export PUBLICATION_DATE='2027-01-24'
if deploy legacy false; then fail 'Nothing may go to the old address after the domain is gone.'; fi
grep -q 'no longer ours' "$WORK/output" || fail "$(<"$WORK/output")"
deploy release false || fail "$(<"$WORK/output")"

printf 'Release delivery tests passed.\n'
