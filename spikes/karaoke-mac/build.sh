#!/bin/bash
# Builds a universal (arm64 + x86_64) lumen-tap binary with an embedded Info.plist.
set -euo pipefail
cd "$(dirname "$0")"
MIN_MACOS=12.0   # runs (and prints a friendly message) on 12.0+; the tap itself needs 14.2+
mkdir -p build
for arch in arm64 x86_64; do
  xcrun swiftc -O -swift-version 5 -target "${arch}-apple-macos${MIN_MACOS}" \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist \
    main.swift -o "build/lumen-tap-${arch}"
done
lipo -create -output build/lumen-tap build/lumen-tap-arm64 build/lumen-tap-x86_64
codesign --force -s - build/lumen-tap
echo "built: $(pwd)/build/lumen-tap"
