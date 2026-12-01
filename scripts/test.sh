#!/usr/bin/env bash
# Run the local checks that CI runs, with the MinGW toolchain on PATH.
#
# Cargo's target directory lives beside the project root
# (D:\Workbuddy\玄熊猫P1管理器-2026-11-01\p1studio-target) — user setting,
# 2026-12-02. The old drive-root ASCII cache was a workaround for a GNU ld
# Unicode bug that this toolchain no longer shows (release builds have been
# linking fine inside the repo). Honour an explicit CARGO_TARGET_DIR.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for dir in "$HOME/.cargo/bin" "$HOME/scoop/shims" /c/gb/mingw64/mingw64/bin /c/msys64/mingw64/bin; do
  [ -d "$dir" ] && PATH="$dir:$PATH"
done
export PATH

if [ -z "${CARGO_TARGET_DIR:-}" ]; then
  # Repo is <project>/01-源码/p1studio; the cache sits at <project>/p1studio-target.
  proj="$(cd "$ROOT/../.." && pwd)"
  CARGO_TARGET_DIR="${proj}/p1studio-target"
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
