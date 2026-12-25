#!/bin/zsh
# Builds Agent Utilities for the iPhone and puts it on an install page, to install from anywhere, away from the Mac.
# The page and its link stay the same; each run replaces the build behind them and says when, and what changed.
#
#   zsh ios/ota/publish.sh "What changed" "Something else that changed"     (each argument a line of notes; none is fine)
#
# Signed like the builds Xcode installs (development, with the iPhone in its profile), so the app keeps its data,
# permissions and push token either way. Each build's number is the time it was made (Settings → Diagnostics shows it).
#
# Where it goes is in ios/ota/config (not in git; see "Installing without the Mac" in the README):
#   host=<ssh host>  folder=<folder on it>  site=<https URL serving that folder>  udid=<the iPhone's UDID>
set -euo pipefail
builtin cd "$(dirname "$0")/.."

[[ -f ota/config ]] || { echo "Create ios/ota/config first (host, folder, site and udid; see the README)."; exit 1; }
source ota/config
: "${host:?}" "${folder:?}" "${site:?}" "${udid:?}"

name=agent-utilities
build=$(date +%Y%m%d.%H%M)
app="$PWD/build/ota/Build/Products/Debug-iphoneos/AgentUtilities.app"
extension="$app/PlugIns/NotificationService.appex"
out="$PWD/build/ota-page"
log="$PWD/build/ota-build.log"

echo "Building $build…"
mkdir -p build
xcodegen generate > /dev/null
xcodebuild -project AgentUtilities.xcodeproj -scheme AgentUtilities -configuration Debug -destination 'generic/platform=iOS' \
    -derivedDataPath build/ota -allowProvisioningUpdates CURRENT_PROJECT_VERSION="$build" build > "$log" 2>&1 \
    || { grep -E "error:" "$log" | sort -u | head -20; echo "BUILD FAILED ($log)"; exit 1; }

# A build iOS would refuse, or one that can't read Health or get pushes, must not reach the page.
codesign --verify --deep --strict "$app"
[[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$app/Info.plist")" == "$build" ]] || { echo "wrong build number"; exit 1; }
for bundle in "$app" "$extension"; do
    security cms -D -i "$bundle/embedded.mobileprovision" 2>/dev/null | grep -q "$udid" || { echo "the iPhone isn't in the profile of ${bundle:t}"; exit 1; }
    codesign -d --entitlements - --xml "$bundle" 2>/dev/null | grep -q "com.apple.developer.healthkit" || { echo "${bundle:t} has no HealthKit entitlement"; exit 1; }
done
codesign -d --entitlements - --xml "$app" 2>/dev/null | grep -q "aps-environment" || { echo "the app has no push entitlement"; exit 1; }

echo "Packaging…"
[[ -d "$out" ]] && find "$out" -mindepth 1 -delete
mkdir -p "$out/Payload"
ditto "$app" "$out/Payload/AgentUtilities.app"
(builtin cd "$out" && zip -qry -X "$name-$build.ipa" Payload)
ipa="$out/$name-$build.ipa"
python3 ota/page.py "$build" "$(stat -f %z "$ipa")" "$site/$name-$build.ipa" "$site" "$out" "$@"

echo "Uploading $(($(stat -f %z "$ipa") / 1000000)) MB…"
# The build first, then where it is, then the page, so the page never points at a build that isn't all there.
ssh "$host" "mkdir -p '$folder/.staging'"
rsync -q --partial "$ipa" "$out/manifest.plist" "$out/index.html" "$host:$folder/.staging/"
ssh "$host" "builtin cd '$folder' && chmod 644 .staging/* && mv '.staging/$name-$build.ipa' . && mv .staging/manifest.plist . \
    && mv .staging/index.html . && ls -1t $name-*.ipa | tail -n +3 | xargs -r rm -f"

[[ "$(curl -sf "$site/$name-$build.ipa" | shasum -a 256)" == "$(shasum -a 256 < "$ipa")" ]] || { echo "the served build differs"; exit 1; }
curl -sf "$site/manifest.plist" | plutil -lint -s - || { echo "the manifest isn't being served"; exit 1; }
curl -sf "$site/" | grep -q "$build" || { echo "the page wasn't updated"; exit 1; }
echo "Live: $site/  (build $build)"
