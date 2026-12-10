#!/bin/bash
# Prints the path of a cargo that works, or nothing.
#
# Looked for where Rust actually ends up on a Mac, not only on PATH. A double-clicked .command file, a launchd job or
# a plain "bash script.sh" often has neither ~/.cargo/bin nor Homebrew's rustup on its PATH, and rustup's shims can be
# missing or have no default toolchain while the toolchain itself is sitting in ~/.rustup. Looking only on PATH and in
# ~/.cargo/bin is how the installer came to say "Rust isn't installed" on a Mac that had it (Dec 9, 2026).
found=""
try() {
  if [ -z "$found" ] && [ -n "$1" ] && [ -x "$1" ] && "$1" --version >/dev/null 2>&1; then found="$1"; fi
  return 0
}
try "$(command -v cargo 2>/dev/null)"
try "${CARGO_HOME:-$HOME/.cargo}/bin/cargo"
for prefix in /opt/homebrew /usr/local "$HOME/.homebrew" "$HOME/homebrew"; do
  try "$prefix/bin/cargo"
  try "$prefix/opt/rustup/bin/cargo"
  try "$prefix/opt/rust/bin/cargo"
done
# The toolchains themselves: stable first, then whatever is there.
RUSTUP_DIR="${RUSTUP_HOME:-$HOME/.rustup}"
for t in "$RUSTUP_DIR"/toolchains/stable-*/bin/cargo "$RUSTUP_DIR"/toolchains/*/bin/cargo; do
  try "$t"
done
[ -n "$found" ] && echo "$found"
exit 0
