#!/usr/bin/env bash
# Download what a client without any GitHub access would download, and compare it with the
# manifests signed in this run. The signed SHA-512 stands in for the installer itself.
set -Eeuo pipefail

(($# > 0)) || { printf 'No signed manifest to verify.\n' >&2; exit 1; }
downloaded_artifact="$(mktemp)"
downloaded_manifest="$(mktemp)"
trap 'rm -f "$downloaded_artifact" "$downloaded_manifest"' EXIT

for manifest in "$@"; do
  mapfile -t fields < <(node -e '
    const { artifact } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log([artifact.url, artifact.size, Buffer.from(artifact.sha512, "base64").toString("hex")].join("\n"));
  ' "$manifest")
  url="${fields[0]}" size="${fields[1]}" sha512="${fields[2]}"
  verified=false
  for attempt in {1..12}; do
    if curl --fail --silent --show-error --proto '=https' --tlsv1.2 \
        --header 'Cache-Control: no-cache' "${url%/*}/manifest.json" --output "$downloaded_manifest" &&
      cmp "$manifest" "$downloaded_manifest" &&
      curl --fail --silent --show-error --proto '=https' --tlsv1.2 \
        --header 'Cache-Control: no-cache' "$url" --output "$downloaded_artifact" &&
      [[ "$(stat -c '%s' "$downloaded_artifact")" == "$size" ]] &&
      [[ "$(sha512sum "$downloaded_artifact" | cut -d ' ' -f 1)" == "$sha512" ]]; then
      verified=true
      break
    fi
    printf 'Public check %d/12 did not match yet.\n' "$attempt"
    sleep "${VERIFY_DELAY:-5}"
  done
  [[ "$verified" == true ]] || { printf 'Public release verification failed: %s\n' "$url" >&2; exit 1; }
  printf 'Verified without GitHub access: %s\n' "$url"
done
