#!/bin/bash
set -euo pipefail

archives="$HOME/Library/Developer/Xcode/Archives/mutter"
highest_archived_build=0
if [ -d "$archives" ]; then
  for archive_folder in "$archives"/*-*; do
    [ -d "$archive_folder" ] || continue
    archived_build="${archive_folder##*-}"
    if [[ "$archived_build" =~ ^[0-9]+$ ]] && [ "$archived_build" -gt "$highest_archived_build" ]; then
      highest_archived_build="$archived_build"
    fi
  done
fi
build_number="${IOS_BUILD_NUMBER:-$((highest_archived_build + 1))}"
echo "Uploading Mutter build $build_number to TestFlight."
deploy_config="${MUTTER_DEPLOY_CONFIG:-$HOME/.config/mutter/deploy.json}"
release_credentials="$HOME/.config/ios-release.json"

if [ ! -f "$release_credentials" ]; then
  echo "This runner has no $release_credentials with the App Store Connect key and team." >&2
  exit 1
fi
if [ ! -f "$deploy_config" ]; then
  echo "This runner has no signing keychain settings at $deploy_config." >&2
  exit 1
fi

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
repository_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repository_root"

xcode-slot run --rc --label "gitboy-mutter-testflight" -- \
  /usr/bin/caffeinate -ims \
  python3 scripts/release-ios.py \
    --build-number "$build_number" \
    --deploy-config "$deploy_config" \
    --upload
