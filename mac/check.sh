#!/bin/bash
# Typecheck the engine and the voice app and run the unit tests; results go to .check.log.
cd "$(dirname "$0")/.." || exit 1
{
  echo "== typecheck $(date)"
  npx tsc -p tsconfig.json --noEmit 2>&1 | tail -60
  echo "TSC_EXIT=${PIPESTATUS[0]}"
  echo "== voice app"
  if command -v swiftc >/dev/null 2>&1; then
    swiftc -typecheck -swift-version 5 -parse-as-library mac/JarvisVoice/*.swift 2>&1 | grep -E "error|warning: (var|imm|unused)" | head -40
    echo "SWIFT_EXIT=${PIPESTATUS[0]}"
  else
    echo "SWIFT_EXIT=noswiftc"
  fi
  echo "== core (Rust)"
  CARGO="$(bash mac/find-cargo.sh 2>/dev/null || true)"
  if [ -f core/Cargo.toml ] && [ -n "$CARGO" ]; then
    (cd core && PATH="$(dirname "$CARGO"):$PATH" "$CARGO" test --locked > ../.core-test.log 2>&1)
    echo "CORE_EXIT=$?"
    grep -E "^test result|FAILED|panicked|^error" .core-test.log | head -20
  else
    echo "CORE_EXIT=nocargo"
  fi
  echo "== tests"
  npm test 2>&1 | grep -E "^(# |ℹ |not ok|  ---|    (error|expected|actual))|✖|reply nobody asked|never stamps|replies are given whole" | head -60
  echo "TEST_EXIT=${PIPESTATUS[0]}"
} > .check.log 2>&1
cat .check.log
