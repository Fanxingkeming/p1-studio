#!/usr/bin/env bash
# Run the local checks that CI runs, with the MinGW toolchain on PATH.
#
# The project lives under a path containing Chinese characters; GNU ld can
# fail with "Invalid argument" when its output path is Unicode. Use an ASCII
# cache directory for Cargo's target by default, while still honouring an
# explicit CARGO_TARGET_DIR.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for dir in "$HOME/.cargo/bin" "$HOME/scoop/shims" /c/gb/mingw64/mingw64/bin /c/msys64/mingw64/bin; do
  [ -d "$dir" ] && PATH="$dir:$PATH"
done
export PATH

if [ -z "${CARGO_TARGET_DIR:-}" ]; then
  # tauri-winres' windres invocation does not quote paths containing spaces,
  # and the default profile path ("Keming Zhao") contains one. Prefer a
  # writable no-space drive root on Windows, then fall back to /tmp.
  for base in /d /c; do
    if [ -d "$base" ] && [ -w "$base" ]; then
      CARGO_TARGET_DIR="${base}:/p1studio-target"
      break
    fi
  done
  CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-${TMPDIR:-/tmp}/p1studio-target}"
fi
export CARGO_TARGET_DIR

# include_bytes! resolves these at compile time; the tests do not execute the
# 32-bit helper, but the files still have to exist. Release builds need the
# real vendor files, so a placeholder here is not enough for build.sh.
for f in upgrade-helper.exe HIDUsb.dll ucrtbased.dll msvcp140.dll vcruntime140.dll; do
  if [ ! -f "$ROOT/src-tauri/resources/$f" ]; then
    echo "missing src-tauri/resources/$f (vendor upgrade component)" >&2
    exit 1
  fi
done

cargo test --manifest-path "$ROOT/src-tauri/Cargo.toml" --locked "$@"
node --check "$ROOT/ui/app.js"
node "$ROOT/tests/poke-verdict.test.js"
# Needs jsdom; the test exits 0 with a "skipped" line when it is absent, so a
# clean checkout still passes. Install with:
#   npm install --no-save jsdom
node "$ROOT/tests/ui-smoke.test.js"
