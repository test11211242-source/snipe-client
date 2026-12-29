#!/usr/bin/env bash
# Upload one signed release to one update channel. Runs in the publication workflow:
# installer first, checked over public HTTPS, and only then the manifest.
set -Eeuo pipefail

channel="$1" manifest="$2" bootstrap="$3"
case "$channel" in
  release)
    remote_dir='/var/lib/crtools-updates/downloads/v2'
    public_base='https://updates.crtools.xyz/downloads/v2'
    ;;
  legacy)
    # The domain is not renewed: from 24.01.2027 the address may be a stranger's.
    if [[ "${PUBLICATION_DATE:-$(date -u +%F)}" > '2027-01-23' ]]; then
      printf 'The old domain is no longer ours: nothing is published there.\n' >&2
      exit 1
    fi
    remote_dir='/home/ubuntu/snipe-shared/data/updates/downloads/v2'
    public_base='https://updates.artcsworld.xyz/downloads/v2'
    ;;
  test)
    remote_dir='/var/lib/crtools-updates/downloads/v2-test'
    public_base="${TEST_PUBLIC_BASE:-https://updates.crtools.xyz/downloads/v2-test}"
    ;;
  *)
    printf 'Unknown update channel: %s\n' "$channel" >&2
    exit 1
    ;;
esac
[[ "$bootstrap" == true || "$bootstrap" == false ]]

remote="$SERVER_USER@$SERVER_HOST"
ssh_options=(-o BatchMode=yes -o IdentitiesOnly=yes -i "$HOME/.ssh/id_ed25519")
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

ssh "${ssh_options[@]}" "$remote" "install -d -m 0755 '$remote_dir'" </dev/null
scp "${ssh_options[@]}" "$ARTIFACT_PATH" "$remote:$remote_dir/$ARTIFACT_NAME.new.$CORRELATION_ID"
scp "${ssh_options[@]}" "$manifest" "$remote:$remote_dir/manifest.json.new.$CORRELATION_ID"

promote() {
  local arguments=(
    --directory "$remote_dir"
    --public-base "$public_base"
    --version "$RELEASE_VERSION"
    --artifact-name "$ARTIFACT_NAME"
    --artifact-sha512-hex "$ARTIFACT_SHA512_HEX"
    --staging-id "$CORRELATION_ID"
    --phase "$1"
  )
  if [[ "$bootstrap" == true ]]; then arguments+=(--bootstrap); fi
  local remote_command='bash -s --' argument quoted
  for argument in "${arguments[@]}"; do
    printf -v quoted ' %q' "$argument"
    remote_command+="$quoted"
  done
  ssh "${ssh_options[@]}" "$remote" "$remote_command" <"$script_dir/promote-update.sh"
}

result="$(promote prepare)"
case "$result" in
  PREPARED)
    downloaded="$(mktemp)"
    trap 'rm -f "$downloaded"' EXIT
    verified=false
    for attempt in {1..12}; do
      if curl --fail --silent --show-error --proto '=https' --tlsv1.2 \
          --header 'Cache-Control: no-cache' "$public_base/$ARTIFACT_NAME" --output "$downloaded" &&
        [[ "$(sha512sum "$downloaded" | cut -d ' ' -f 1)" == "$ARTIFACT_SHA512_HEX" ]]; then
        verified=true
        break
      fi
      printf 'Public installer check %d/12 did not match yet.\n' "$attempt"
      sleep "${VERIFY_DELAY:-5}"
    done
    if [[ "$verified" != true ]]; then
      printf 'Public installer verification failed; the %s manifest was not changed.\n' "$channel" >&2
      exit 1
    fi
    [[ "$(promote commit)" == PROMOTED ]] || {
      printf 'Manifest commit returned an unexpected result.\n' >&2
      exit 1
    }
    ;;
  ALREADY_CURRENT) ;;
  *)
    printf 'Unexpected prepare result: %s\n' "$result" >&2
    exit 1
    ;;
esac
printf '%s channel: %s is live.\n' "$channel" "$RELEASE_VERSION"
