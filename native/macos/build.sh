#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
target="$(uname -m)-apple-macosx14.2"
swiftc -O -target "$target" -module-cache-path "${TMPDIR:-/tmp}/desktop-call-swift-cache" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist \
  AudioCapture.swift -o audio-capture
codesign --force --sign - audio-capture
