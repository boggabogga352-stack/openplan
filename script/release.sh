#!/usr/bin/env bash
#
# Build every artifact this repository publishes, from a machine with the
# toolchain and network access. The CI job runs the same steps; this script is
# what to use when CI is unavailable or you want the files locally.
#
#   ./script/release.sh            # build for the host plus the cross targets
#   ./script/release.sh 2.6.4      # explicit version
#
# Output: dist/release/*.tar.gz, *.zip, *.AppImage
#
# Requires: bun 1.4.4, tar, curl. The platform helper packages for each cross
# target must be installed first (the build script names the missing one).
set -euo pipefail

VERSION="${1:-$(node -p "require('./package.json').version")}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/dist/release"
export OPENPLAN_CHANNEL=latest
export OPENPLAN_VERSION="$VERSION"

targets=(linux-x64 windows-x64 darwin-arm64)

cd "$ROOT"
mkdir -p "$OUT"

build() {
  local target="$1"
  echo "==> $target"
  OPENPLAN_TARGET="$target" bun run --cwd packages/cli script/build.ts \
    --skip-install --skip-web-ui --outdir="$OUT/build/$target"
}

pack() {
  local target="$1" dir
  dir="$OUT/build/cli-$target"
  case "$target" in
    windows-*)
      (cd "$dir" && zip -qr "$OUT/openplan-$target.zip" .)
      ;;
    *)
      (cd "$dir" && tar -czf "$OUT/openplan-$target.tar.gz" .)
      ;;
  esac
}

appimage() {
  local dir="$OUT/AppDir"
  rm -rf "$dir"
  mkdir -p "$dir/usr/bin" "$dir/usr/share/applications" "$dir/usr/share/icons/hicolor/256x256/apps"
  cp "$OUT/build/cli-linux-x64/bin/openplan" "$dir/usr/bin/openplan"
  cp packages/desktop/apps/desktop/assets/icon/linux/256.png "$dir/openplan.png"
  cp "$dir/openplan.png" "$dir/usr/share/icons/hicolor/256x256/apps/openplan.png"
  printf '#!/bin/sh\nHERE="$(dirname "$(readlink -f "$0")")"\nexec "$HERE/usr/bin/openplan" "$@"\n' > "$dir/AppRun"
  chmod +x "$dir/AppRun"
  printf '[Desktop Entry]\nType=Application\nName=OpenPlan\nComment=Local-first AI coding agent\nExec=openplan\nIcon=openplan\nTerminal=true\nCategories=Development;\n' > "$dir/openplan.desktop"
  cp "$dir/openplan.desktop" "$dir/usr/share/applications/openplan.desktop"

  local tool="$OUT/appimagetool"
  if [ ! -x "$tool" ]; then
    curl -fsSL -o "$tool" \
      https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage
    chmod +x "$tool"
  fi
  ARCH=x86_64 "$tool" --no-appstream "$dir" "$OUT/OpenPlan-$VERSION-x64.AppImage"
  rm -rf "$dir"
}

source_archives() {
  git archive --format=zip --prefix="openplan-$VERSION/" -o "$OUT/openplan-$VERSION-source.zip" HEAD
  git archive --format=tar.gz --prefix="openplan-$VERSION/" -o "$OUT/openplan-$VERSION-source.tar.gz" HEAD
}

for target in "${targets[@]}"; do
  build "$target"
  pack "$target"
done

appimage
source_archives
rm -rf "$OUT/build"

ls -lh "$OUT"
