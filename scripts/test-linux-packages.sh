#!/usr/bin/env bash
# Inspect a verified release download directory, or Tauri's bundle tree.
# AppImage extraction executes its runtime. Use only trusted build artifacts.
set -euo pipefail
deb_dir= rpm_dir= image_dir=
if [[ ${1:-} == --tauri ]]; then
  deb_dir=deb/ rpm_dir=rpm/ image_dir=appimage/
  shift
fi
if [[ $# != 1 && ( $# != 2 || $2 != --smoke ) ]]; then
  echo "Usage: bash scripts/test-linux-packages.sh [--tauri] <directory> [--smoke]" >&2
  exit 2
fi

version="$(jq -er .version "$(dirname "$0")/../src-tauri/tauri.conf.json")"
bundle="$(cd -- "$1" && pwd -P)"
deb="$bundle/${deb_dir}Paperling_${version}_amd64.deb"
rpm="$bundle/${rpm_dir}Paperling-$version-1.x86_64.rpm"
image="$bundle/${image_dir}Paperling_${version}_amd64.AppImage"
work="$(mktemp -d "${RUNNER_TEMP:-/tmp}/paperling-linux.XXXXXX")"
trap 'rm -rf -- "$work"' EXIT
cd "$work"

# INST-04. Inspect the real packages without installing them or mounting FUSE.
test "$(dpkg-deb --field "$deb" Architecture)" = amd64
test "$(rpm -qp --queryformat '%{ARCH}' "$rpm")" = x86_64
dpkg-deb --extract "$deb" deb
mkdir rpm
# INST-05. Ubuntu's rpm2cpio can exit 1 after copying a payload whose archive
# size tag is absent. Check the digests and extract directly with libarchive.
rpm --checksig --nosignature "$rpm"
bsdtar -xf "$rpm" -C rpm
# GitHub downloads do not carry an executable bit. Leave the originals alone.
install -m 700 "$image" ./Paperling.AppImage
env -i PATH=/usr/bin:/bin HOME="$work" ./Paperling.AppImage --appimage-extract > /dev/null
test -x squashfs-root/AppRun
for root in deb rpm squashfs-root; do
  binary="$root/usr/bin/paperling"
  desktop="$root/usr/share/applications/Paperling.desktop"
  test -x "$binary"
  file -L "$binary" | grep -E 'ELF 64-bit LSB .*x86-64,'
  desktop-file-validate "$desktop"
  grep -Fx 'Exec=paperling %f' "$desktop"
  grep -Fx 'MimeType=text/markdown;' "$desktop"
done

if [[ ${2:-} == --smoke ]]; then
  # INST-06. A blank native window can still appear after a frontend error.
  # Only the frontend sets this title once it has opened the requested file.
  mkdir -m 700 home runtime
  env -i PATH=/usr/bin:/bin HOME="$work/home" XDG_RUNTIME_DIR="$work/runtime" LANG=C.UTF-8 \
    GDK_BACKEND=x11 GSETTINGS_BACKEND=memory LIBGL_ALWAYS_SOFTWARE=1 \
    timeout -k 5s 60s xvfb-run -a -s '-screen 0 1280x800x24' dbus-run-session -- bash -eu <<'SMOKE'
note="Paperling-$$"
printf '# Paperling\n\nOpened from the extracted Debian package.\n' > "$HOME/$note.md"
deb/usr/bin/paperling "$HOME/$note.md" &
app=$!
trap 'kill "$app" 2>/dev/null || true; wait "$app" || true' EXIT
title="$note.md - Paperling"
if ! window=$(timeout 40s xdotool search --sync --onlyvisible --limit 1 --name "^$note[.]md - Paperling$"); then
  echo "::error::No visible window titled $title"
  exit 1
fi
sleep 1
kill -0 "$app"
test "$(xdotool getwindowname "$window")" = "$title"
echo "Opened $title"
SMOKE
fi
