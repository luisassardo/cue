#!/bin/zsh
# Build CUE.app from CueApp.swift with swiftc, sign it with
# your Developer ID (no Xcode project). Output: native/CUE.app
#
#   cd native && ./build.sh
#   open CUE.app
#
# Signed with a Developer ID Application cert + hardened runtime, so it launches
# with no Gatekeeper "unsigned" prompt on this Mac. To hand it to OTHER Macs
# warning-free, notarize it too — see the commented block at the end.

set -e
cd "$(dirname "$0")"                        # CUE/native
NATIVE_DIR="$(pwd)"
APP="CUE.app"
BUNDLE="$APP/Contents"

# ── Local, un-committed config (native/cue.conf, gitignored) ─────────
# Keeps your personal path + cert out of the public repo. Example file:
#   WORKSHOP_DIR="/Users/you/Decks"
#   SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)"
[ -f cue.conf ] && source ./cue.conf

# The folder that holds your decks (baked into the app as its default; you can
# still change it at runtime via File ▸ Open Workshop Folder…). Override with
# env or cue.conf. Empty ⇒ the app defaults to ~/Desktop on first run.
: ${WORKSHOP_DIR:=""}

# Signing identity. Empty ⇒ ad-hoc sign (runs locally; other Macs need it signed
# with a real Developer ID). Override with env or cue.conf.
: ${SIGN_IDENTITY:="-"}

echo "▸ Compiling CueApp.swift …"
rm -rf "$APP"
mkdir -p "$BUNDLE/MacOS" "$BUNDLE/Resources"

# Universal binary: Apple Silicon and Intel Macs. Set ARCHS="arm64" (or
# x86_64) for a quicker single-architecture build.
ARCHS=(${=ARCHS:-arm64 x86_64})
SLICES=()
for A in $ARCHS; do
    swiftc -parse-as-library -O -target "$A-apple-macos13.0" \
        -o "$BUNDLE/MacOS/CUE-$A" CueApp.swift
    SLICES+=("$BUNDLE/MacOS/CUE-$A")
done
lipo -create -output "$BUNDLE/MacOS/CUE" $SLICES
rm -f $SLICES

cp Info.plist "$BUNDLE/Info.plist"

# Version comes from package.json (the single source of truth).
VERSION=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' ../package.json | head -1)
if [ -n "$VERSION" ]; then
    /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$BUNDLE/Info.plist"
    echo "▸ Version $VERSION"
fi

# Bake the decks folder into the bundle's Info.plist so the signed app opens it
# by default — WITHOUT an external symlink (a symlink to an absolute path outside
# the bundle breaks codesign/notarization). Skipped when WORKSHOP_DIR is empty.
/usr/libexec/PlistBuddy -c "Delete :WorkshopFolder" "$BUNDLE/Info.plist" 2>/dev/null || true
if [ -n "$WORKSHOP_DIR" ]; then
    /usr/libexec/PlistBuddy -c "Add :WorkshopFolder string $WORKSHOP_DIR" "$BUNDLE/Info.plist"
    echo "▸ Decks folder: $WORKSHOP_DIR"
else
    echo "▸ No WORKSHOP_DIR set — app will default to ~/Desktop (change via File ▸ Open Workshop Folder…)"
fi

# Optional icon.
if [ -f ../brand/AppIcon.icns ]; then
    cp ../brand/AppIcon.icns "$BUNDLE/Resources/AppIcon.icns"
    /usr/libexec/PlistBuddy -c "Add :CFBundleIconFile string AppIcon" "$BUNDLE/Info.plist" 2>/dev/null || true
fi

# Real Developer ID identities get a hardened runtime + secure timestamp;
# ad-hoc ("-") signing skips the timestamp (no timestamp service for ad-hoc).
if [ "$SIGN_IDENTITY" = "-" ]; then
    echo "▸ Ad-hoc signing (set SIGN_IDENTITY in cue.conf for a Developer ID)"
    SIGN_ARGS=(--force --sign -)
else
    echo "▸ Signing with: $SIGN_IDENTITY"
    SIGN_ARGS=(--force --options runtime --timestamp --sign "$SIGN_IDENTITY")
fi
codesign "${SIGN_ARGS[@]}" "$BUNDLE/MacOS/CUE"
codesign "${SIGN_ARGS[@]}" "$APP"

echo "▸ Verifying signature …"
codesign --verify --strict --verbose=2 "$APP"
spctl -a -vv "$APP" 2>&1 || true   # unnotarized Developer ID / ad-hoc is expected & fine locally

echo "✓ Built + signed $NATIVE_DIR/$APP"
echo "  Launch it:  open \"$NATIVE_DIR/$APP\""

# ── Notarization (optional — for warning-free use on OTHER Macs) ──────────────
# Requires a real Developer ID identity (above) plus a one-time notarytool
# credential (app-specific password from appleid.apple.com):
#   xcrun notarytool store-credentials deckmanager \
#     --apple-id "you@example.com" --team-id "YOURTEAMID" --password "xxxx-xxxx-xxxx-xxxx"
# Then, after signing above:
#   ditto -c -k --keepParent "$APP" "CUE.zip"
#   xcrun notarytool submit "CUE.zip" --keychain-profile deckmanager --wait
#   xcrun stapler staple "$APP"
