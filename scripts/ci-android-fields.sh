#!/bin/bash
# Runs the Android device tests on a throwaway emulator, with the APKs the GitHub
# android workflow built from this commit. Builds and installs nothing on the Mac.
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
tests="${ANDROID_TEST_CLASSES:-com.alaarab.mutter.TextFieldsTest,com.alaarab.mutter.EditorTest,com.alaarab.mutter.RobustnessTest}"
serial="emulator-5584"
adb=("$sdk/platform-tools/adb" -s "$serial")
results="$PWD/android-results"
work="$(mktemp -d)"
server_pid=""
emulator_pid=""

cleanup() {
  [ -z "$emulator_pid" ] || kill "$emulator_pid" 2>/dev/null || true
  [ -z "$server_pid" ] || kill "$server_pid" 2>/dev/null || true
  wait 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

rm -rf "$results"
mkdir -p "$results" "$work/avd/fields.avd" "$work/apk"
for tool in "$sdk/platform-tools/adb" "$sdk/emulator/emulator"; do
  [ -x "$tool" ] || { echo "Missing on this Mac: $tool" >&2; exit 1; }
done
# Any phone image from Android 10 on will do, the newest first.
image="$(cd "$sdk" && find system-images -mindepth 3 -maxdepth 3 -type d -path '*/android-[0-9]*/google_apis*/arm64-v8a' 2>/dev/null |
  sort -t- -k3 -rV | head -1 || true)"
[ -n "$image" ] || { echo "No arm64 system image in $sdk:" >&2; find "$sdk/system-images" -maxdepth 3 >&2 || true; exit 1; }
target="$(echo "$image" | cut -d/ -f2)"
tag="$(echo "$image" | cut -d/ -f3)"
echo "Emulator image: $image"
for tool in node gh; do
  command -v "$tool" > /dev/null || { echo "Missing on this Mac: $tool" >&2; exit 1; }
done

commit="$(git rev-parse HEAD)"
run="$(gh run list -R alaarab/mutter --workflow android.yml --commit "$commit" --status success \
  --limit 1 --json databaseId --jq '.[0].databaseId')"
[ -n "$run" ] || { echo "No green android run for $commit" >&2; exit 1; }
gh run download "$run" -R alaarab/mutter -n mutter-android-debug -D "$work/apk"
application="$(find "$work/apk" -name 'app-arm64-v8a-debug.apk')"
instrumentation="$(find "$work/apk" -name '*androidTest.apk')"

printf 'path=%s\ntarget=%s\n' "$work/avd/fields.avd" "$target" > "$work/avd/fields.ini"
cat > "$work/avd/fields.avd/config.ini" <<CONFIG
AvdId=fields
abi.type=arm64-v8a
hw.cpu.arch=arm64
hw.cpu.ncore=4
hw.ramSize=2048
hw.lcd.density=420
hw.lcd.width=1080
hw.lcd.height=2424
hw.keyboard=no
hw.gpu.enabled=yes
hw.gpu.mode=auto
image.sysdir.1=$image/
tag.id=$tag
disk.dataPartition.size=4G
CONFIG

node android/test-server.mjs > "$results/server.log" 2>&1 &
server_pid=$!
ANDROID_SDK_ROOT="$sdk" ANDROID_AVD_HOME="$work/avd" "$sdk/emulator/emulator" -avd fields -port 5584 \
  -no-window -no-audio -no-boot-anim -no-snapshot > "$results/emulator.log" 2>&1 &
emulator_pid=$!

for _ in $(seq 180); do
  kill -0 "$emulator_pid" || { tail -20 "$results/emulator.log"; exit 1; }
  [ "$("${adb[@]}" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] && break
  sleep 2
done
[ "$("${adb[@]}" shell getprop sys.boot_completed | tr -d '\r')" = 1 ]
kill -0 "$server_pid"

"${adb[@]}" install -r -t "$application"
"${adb[@]}" install -r -t "$instrumentation"
"${adb[@]}" logcat -c
"${adb[@]}" shell am instrument -w -r -e class "$tests" \
  com.alaarab.mutter.test/androidx.test.runner.AndroidJUnitRunner | tee "$results/tests.txt"
"${adb[@]}" logcat -d > "$results/logcat.txt"
"${adb[@]}" emu kill > /dev/null || true

# am instrument exits with 0 even when tests fail.
grep -q '^OK (' "$results/tests.txt"
