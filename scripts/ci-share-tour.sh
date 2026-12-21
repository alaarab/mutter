#!/bin/bash
set -euo pipefail

sharers_host="${SHARE_TOUR_SHARERS_HOST:-omarchy}"
share_tour_port=64742
simulator_name="mutter-share-tour"
simulator_type="${SHARE_TOUR_DEVICE_TYPE:-iPhone 18 Pro}"
results="$PWD/share-tour-results"

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
rm -rf "$results" ShareTour.xcresult
mkdir -p "$results/screenshots"

python3 -I - "$sharers_host" "$share_tour_port" > "$results/relay.log" 2>&1 <<'PYTHON' &
import socket
import sys
import threading

remote_host = sys.argv[1]
port = int(sys.argv[2])


def pump(source, destination):
    try:
        while True:
            chunk = source.recv(65536)
            if not chunk:
                break
            destination.sendall(chunk)
    except OSError:
        pass
    finally:
        for connection in (source, destination):
            try:
                connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
listener.bind(("127.0.0.1", port))
listener.listen(16)
print(f"relaying 127.0.0.1:{port} to {remote_host}:{port}", flush=True)
while True:
    local_connection, _ = listener.accept()
    try:
        remote_connection = socket.create_connection((remote_host, port), timeout=10)
        remote_connection.settimeout(None)
    except OSError as error:
        print(f"relay could not reach {remote_host}:{port}: {error}", flush=True)
        local_connection.close()
        continue
    threading.Thread(target=pump, args=(local_connection, remote_connection), daemon=True).start()
    threading.Thread(target=pump, args=(remote_connection, local_connection), daemon=True).start()
PYTHON
relay_pid=$!

simulator_udid=""
recorder_pid=""
finish_tour() {
  if [ -n "$recorder_pid" ]; then
    kill -INT "$recorder_pid" 2>/dev/null || true
    wait "$recorder_pid" 2>/dev/null || true
  fi
  if [ -n "$simulator_udid" ]; then
    xcrun simctl shutdown "$simulator_udid" 2>/dev/null || true
  fi
  kill "$relay_pid" 2>/dev/null || true
}
trap finish_tour EXIT

for attempt in $(seq 1 20); do
  if nc -z -G 3 127.0.0.1 "$share_tour_port"; then
    break
  fi
  sleep 1
done
if ! nc -z -G 3 "$sharers_host" "$share_tour_port"; then
  echo "Start the sharers first: FAKE_HOST=0.0.0.0 node scripts/share-tour-sharers.mjs $share_tour_port on $sharers_host." >&2
  exit 1
fi

xcodegen generate
/usr/bin/caffeinate -ims xcodebuild build-for-testing \
  -project Mutter.xcodeproj \
  -scheme Mutter \
  -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath ShareTourBuild \
  -skipPackagePluginValidation \
  CODE_SIGNING_ALLOWED=NO

simulator_udid=$(xcrun simctl list devices available -j | python3 -I -c '
import json
import sys
name = sys.argv[1]
devices = [device for runtime in json.load(sys.stdin)["devices"].values() for device in runtime]
print(next((device["udid"] for device in devices if device["name"] == name), ""))
' "$simulator_name")
if [ -z "$simulator_udid" ]; then
  simulator_udid=$(xcrun simctl create "$simulator_name" "$simulator_type")
fi
xcrun simctl boot "$simulator_udid" 2>/dev/null || true
xcrun simctl bootstatus "$simulator_udid"
xcrun simctl status_bar "$simulator_udid" override --time 9:41 --batteryState charged --batteryLevel 100 --cellularBars 4 --wifiBars 3
xcrun simctl io "$simulator_udid" recordVideo --codec h264 --force "$results/share-tour.mp4" &
recorder_pid=$!

share_test_classes=(-only-testing:MutterUITests/ShareFitTests)
if [ -f MutterUITests/ShareTourTests.swift ]; then
  share_test_classes+=(-only-testing:MutterUITests/ShareTourTests)
fi

test_status=0
/usr/bin/caffeinate -ims xcodebuild test-without-building \
  -project Mutter.xcodeproj \
  -scheme Mutter \
  -destination "id=$simulator_udid" \
  -derivedDataPath ShareTourBuild \
  -parallel-testing-enabled NO \
  "${share_test_classes[@]}" \
  -resultBundlePath ShareTour.xcresult \
  CODE_SIGNING_ALLOWED=NO || test_status=$?

kill -INT "$recorder_pid" 2>/dev/null || true
wait "$recorder_pid" 2>/dev/null || true
recorder_pid=""

xcrun xcresulttool export attachments --path ShareTour.xcresult --output-path "$results/raw"
python3 -I - "$results" <<'PYTHON'
import json
import re
import shutil
import sys
from pathlib import Path

results = Path(sys.argv[1])
manifest = json.loads((results / "raw/manifest.json").read_text())
for test in manifest:
    for attachment in test["attachments"]:
        if not attachment["exportedFileName"].endswith(".png"):
            continue
        readable = re.sub(r"_\d+_[0-9A-Fa-f-]+(\.\w+)$", r"\1", attachment["suggestedHumanReadableName"])
        readable = re.sub(r"[^\w.-]", "-", readable)
        shutil.copyfile(results / "raw" / attachment["exportedFileName"], results / "screenshots" / readable)
PYTHON
rm -rf "$results/raw"
ls "$results/screenshots"
exit "$test_status"
