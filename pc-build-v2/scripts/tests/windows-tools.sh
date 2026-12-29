# Sourced by the shell tests. Git Bash on the owner's PC has no flock or python3, and Windows
# does not keep Unix file modes. On Linux nothing changes.
on_windows=false
case "$(uname -s)" in
  MINGW* | MSYS*)
    on_windows=true
    windows_tools="$(mktemp -d)"
    windows_python=''
    while IFS= read -r candidate; do
      # The Microsoft Store shortcut has the same name but only prints an advertisement.
      if "$candidate" -c '' >/dev/null 2>&1; then
        windows_python="$candidate"
        break
      fi
    done < <(type -aP python.exe)
    [[ -n "$windows_python" ]] || { printf 'Python is required.\n' >&2; exit 1; }
    printf '#!/usr/bin/env bash\nexit 0\n' >"$windows_tools/flock"
    printf '#!/usr/bin/env bash\n"%s" "$@" | tr -d "\\r"\nexit "${PIPESTATUS[0]}"\n' \
      "$windows_python" >"$windows_tools/python3"
    export PATH="$windows_tools:$PATH"
    ;;
esac

remove_windows_tools() {
  if [[ "$on_windows" == true ]]; then rm -rf -- "$windows_tools"; fi
}

has_mode() {
  [[ "$on_windows" == true || "$(stat -c '%a' "$1")" == "$2" ]]
}
