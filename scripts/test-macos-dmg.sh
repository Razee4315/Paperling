#!/usr/bin/env bash
# INST-03. Check the executable inside the DMG people actually download.
set -euo pipefail
if [[ $# != 1 ]]; then
  echo "Usage: bash scripts/test-macos-dmg.sh <directory>" >&2
  exit 2
fi
images=("$1"/*.dmg)
[[ ${#images[@]} == 1 && -s "${images[0]}" ]] || { echo "Expected one nonempty DMG" >&2; exit 1; }
mountpoint="$(mktemp -d "${RUNNER_TEMP:-/tmp}/paperling-dmg.XXXXXX")"
hdiutil attach -readonly -nobrowse -mountpoint "$mountpoint" "${images[0]}"
trap 'hdiutil detach "$mountpoint"' EXIT
contents="$mountpoint/Paperling.app/Contents"
name="$(plutil -extract CFBundleExecutable raw -o - "$contents/Info.plist")"
binary="$contents/MacOS/$name"
test -x "$binary"
lipo -archs "$binary"
lipo "$binary" -verify_arch arm64 x86_64
