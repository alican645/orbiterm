#!/bin/bash
# RemoteScreen.swift's tests (pure, built on its own as tests/approval is).
set -euo pipefail
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
swiftc -O ../../Sources/AtalayTerminal/RemoteScreen.swift main.swift -o "$out/remotescreen-tests"
"$out/remotescreen-tests"
