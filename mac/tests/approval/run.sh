#!/bin/bash
# ApprovalPrompt.swift's tests (no XCTest target in Package.swift: the file is pure, so it builds on its own with these checks).
set -euo pipefail
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
swiftc -O ../../Sources/AtalayTerminal/ApprovalPrompt.swift main.swift -o "$out/approval-tests"
"$out/approval-tests" fixtures
