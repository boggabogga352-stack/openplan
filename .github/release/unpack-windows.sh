#!/usr/bin/env bash
# unpack-windows.sh <npm-windows dir> <work dir>: lays out cli/<target>/package from the Windows CLI npm tarballs
# so the signing action can Authenticode-sign openplan.exe.
. "$(dirname "$0")/lib.sh"

in=$(posix "$1") work=$(posix "$2")
mkdir -p "$work"
for target in windows-arm64 windows-x64 windows-x64-baseline; do
  mkdir -p "$work/cli/$target"
  tar -xzf "$in/openplan-cli-$target-$OPENPLAN_VERSION.tgz" -C "$work/cli/$target"
  test -s "$work/cli/$target/package/bin/openplan.exe" || die "Missing openplan.exe for $target"
done
