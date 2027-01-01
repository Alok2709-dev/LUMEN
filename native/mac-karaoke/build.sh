#!/bin/bash
# LUMEN 4.3 — Karaoke: builds the universal (arm64 + x86_64), ad-hoc signed
# lumen-karaoke helper into build/native/lumen-karaoke (electron-builder copies it
# into LUMEN.app/Contents/Resources on macOS). Needs Xcode 15.1+ (macOS 14.2 SDK).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT="$ROOT/build/native"
if [ "$(uname -s)" != "Darwin" ]; then
  echo "lumen-karaoke: skipped (macOS only)"
  exit 0
fi
# Runs (and answers "unsupported-os") on macOS 12+, like Electron 39; taps need 14.2+
MIN_MACOS=12.0
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$OUT"
for arch in arm64 x86_64; do
  xcrun swiftc -O -swift-version 5 -target "${arch}-apple-macos${MIN_MACOS}" \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$HERE/Info.plist" \
    "$HERE/main.swift" -o "$TMP/lumen-karaoke-${arch}"
done
lipo -create -output "$OUT/lumen-karaoke" "$TMP/lumen-karaoke-arm64" "$TMP/lumen-karaoke-x86_64"
chmod 755 "$OUT/lumen-karaoke"
# Ad-hoc, like the rest of LUMEN.app (package.json build.mac.identity "-")
codesign --force --sign - --identifier dev.alok.lumen.karaoke "$OUT/lumen-karaoke"
lipo -archs "$OUT/lumen-karaoke"
echo "built: $OUT/lumen-karaoke"
