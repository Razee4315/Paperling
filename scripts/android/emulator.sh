#!/usr/bin/env bash
# ANDR-21. Both APK checks use a clean, accelerated Android 15 device.
# A second argument exercises an in-place upgrade from a signed stable APK.
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true || ${RUNNER_ENVIRONMENT:-} != github-hosted || ${RUNNER_OS:-} != Linux ]]; then
  echo "::error::This check changes KVM access and requires a disposable hosted Linux runner."
  exit 1
fi
if (( $# < 1 || $# > 2 )) || [[ ! -d "$1" || ( $# == 2 && ! -f "$2" ) ]]; then
  echo "::error::Usage: bash scripts/android/emulator.sh <APK directory> [previous-release.apk]"
  exit 1
fi
if (( $# == 2 )); then
  python3 -I -B -m unittest discover -s scripts/android -p test_smoke.py -v
fi

# The draft checkout can differ from the workflow's dispatch SHA.
commit="$(git rev-parse HEAD)"
mkdir -p android-results
echo "Testing the ARM64 APK from $commit" > android-results/build.txt
[[ -c /dev/kvm ]] || { echo "::error::Runner lacks /dev/kvm"; exit 1; }
# Grant only the hosted runner user access to hardware acceleration.
sudo chown "$(id -u)" /dev/kvm
sudo chmod u+rw /dev/kvm

image='system-images;android-35;google_apis;x86_64'
tools="$ANDROID_HOME/cmdline-tools/latest/bin"
timeout 5m "$tools/sdkmanager" --install emulator "$image"
timeout 15s "$ANDROID_HOME/emulator/emulator" -accel-check
export ANDROID_AVD_HOME="$RUNNER_TEMP/avd"
mkdir -p "$ANDROID_AVD_HOME"
timeout 45s "$tools/avdmanager" create avd --name paperling --device pixel_5 --package "$image" <<< no
export PATH="$ANDROID_HOME/platform-tools:$PATH"
export ANDROID_SERIAL=emulator-5554

log="$RUNNER_TEMP/emulator.log"
adb start-server
"$ANDROID_HOME/emulator/emulator" -avd paperling -port 5554 -accel on \
  -no-window -no-audio -no-snapshot -no-boot-anim -gpu swiftshader > "$log" 2>&1 &
pid=$!
cleanup() {
  if (( $? != 0 )); then
    grep -Ei 'KVM|accel|ERROR|FATAL|PANIC|failed' "$log" | tail -n 40 | tee android-results/boot.txt || true
    timeout 5s adb devices -l || true
  fi
  timeout 5s adb emu kill || kill "$pid" 2>/dev/null || true
}
trap cleanup EXIT

deadline=$((SECONDS + 240))
until [[ "$(timeout 5s adb shell getprop sys.boot_completed 2>/dev/null)" == 1 ]]; do
  if ! kill -0 "$pid" 2>/dev/null || (( SECONDS >= deadline )); then
    echo "::error::Android 15 emulator exited or failed to boot within four minutes"
    exit 1
  fi
  sleep 2
done
abis="$(adb shell getprop ro.product.cpu.abilist)"
locale="$(adb shell getprop persist.sys.locale)"
if [[ -z "$locale" ]]; then locale="$(adb shell getprop ro.product.locale)"; fi
echo "Device ABIs: $abis. Locale: $locale." | tee android-results/device.txt
[[ ",$abis," == *,arm64-v8a,* ]] || { echo "::error::Emulator lacks ARM64 translation"; exit 1; }
[[ "$locale" == en || "$locale" == en-* ]] || { echo "::error::Expected an English device"; exit 1; }
adb shell wm dismiss-keyguard
for setting in window_animation_scale transition_animation_scale animator_duration_scale; do
  adb shell settings put global "$setting" 0
done
python3 -I scripts/android/smoke.py "$@"
