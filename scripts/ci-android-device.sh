#!/bin/bash
# Runs the Android device tests on a throwaway emulator, with APKs that are already built.
# Usage: ci-android-device.sh APK_DIRECTORY. Needs ANDROID_HOME with the image below, and node.
set -euo pipefail

sdk="${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK}"
image="system-images/android-36/google_apis/x86_64"
tests="${ANDROID_TEST_CLASSES:-com.alaarab.mutter.TextFieldsTest,com.alaarab.mutter.EditorTest,com.alaarab.mutter.RobustnessTest,com.alaarab.mutter.ChatRestorationTest}"
adb=("$sdk/platform-tools/adb" -s emulator-5584)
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

[ -d "$sdk/$image" ] || { echo "Missing: $sdk/$image" >&2; exit 1; }
application="$(find "$1" -name 'app-x86_64-debug.apk')"
instrumentation="$(find "$1" -name '*androidTest.apk')"
[ -n "$application" ] && [ -n "$instrumentation" ] || { echo "No APKs in $1" >&2; exit 1; }
rm -rf "$results"
mkdir -p "$results" "$work/fields.avd"

printf 'path=%s\ntarget=android-36\n' "$work/fields.avd" > "$work/fields.ini"
cat > "$work/fields.avd/config.ini" <<CONFIG
AvdId=fields
abi.type=x86_64
hw.cpu.arch=x86_64
hw.cpu.ncore=4
hw.ramSize=3072
hw.lcd.density=420
hw.lcd.width=1080
hw.lcd.height=2424
hw.keyboard=no
image.sysdir.1=$image/
tag.id=google_apis
disk.dataPartition.size=4G
CONFIG

node android/test-server.mjs > "$results/server.log" 2>&1 &
server_pid=$!
ANDROID_SDK_ROOT="$sdk" ANDROID_AVD_HOME="$work" "$sdk/emulator/emulator" -avd fields -port 5584 \
  -no-window -no-audio -no-boot-anim -no-snapshot -gpu swiftshader_indirect > "$results/emulator.log" 2>&1 &
emulator_pid=$!

booted=""
for _ in $(seq 180); do
  kill -0 "$emulator_pid" 2>/dev/null || break
  booted="$("${adb[@]}" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r' || true)"
  [ "$booted" = 1 ] && break
  sleep 2
done
[ "$booted" = 1 ] || { echo "The emulator did not start:" >&2; tail -20 "$results/emulator.log" >&2; exit 1; }

# A fresh device keeps every core busy for a minute or two after it reports that it has booted.
# Until then its keyboard app can hang, and key events that pass through it are lost.
cpu_times() { "${adb[@]}" shell head -1 /proc/stat | awk '{ print $5, $2 + $3 + $4 + $5 + $6 + $7 + $8 }'; }
settled=0
for round in $(seq 48); do
  read -r idle_before all_before < <(cpu_times)
  sleep 5
  read -r idle_after all_after < <(cpu_times)
  if [ $(( (idle_after - idle_before) * 100 )) -ge $(( (all_after - all_before) * 75 )) ]; then
    settled=$((settled + 1))
  else
    settled=0
  fi
  [ "$settled" -ge 3 ] && { echo "The emulator settled after $((round * 5)) seconds."; break; }
done
[ "$settled" -ge 3 ] || echo "The emulator is still busy after four minutes; testing anyway."
kill -0 "$server_pid" || { echo "The test server stopped:" >&2; cat "$results/server.log" >&2; exit 1; }

"${adb[@]}" install -r -t "$application"
"${adb[@]}" install -r -t "$instrumentation"
"${adb[@]}" logcat -c || true
"${adb[@]}" shell am instrument -w -e class "$tests" \
  com.alaarab.mutter.test/androidx.test.runner.AndroidJUnitRunner | tee "$results/tests.txt"
"${adb[@]}" logcat -d > "$results/logcat.txt"

# am instrument exits with 0 even when tests fail.
grep -q '^OK (' "$results/tests.txt"
