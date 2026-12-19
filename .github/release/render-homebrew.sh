#!/usr/bin/env bash
# render-homebrew.sh <sign-macos dir> <build-archives dir> <tap dir>: writes Formula openplan-v2.rb with the
# hashes of the signed macOS and the Linux archives.
. "$(dirname "$0")/lib.sh"

macos=$1 archives=$2 tap=$3
sum() { sha256 "$1" | cut -c1-64; }
base="https://openplan.ai/files/bin/$OPENPLAN_VERSION"
cat > "$tap/openplan-v2.rb" <<FORMULA
# typed: false
# frozen_string_literal: true

class OpenplanV2 < Formula
  desc "OpenPlan V2 - the AI coding agent for the terminal"
  homepage "https://github.com/boggabogga352-stack/openplan"
  version "$OPENPLAN_VERSION"
  license "MIT"

  depends_on "ripgrep"
  conflicts_with "openplan", because: "both install an openplan binary"

  on_macos do
    if Hardware::CPU.arm?
      url "$base/openplan-darwin-arm64.zip"
      sha256 "$(sum "$macos/openplan-darwin-arm64.zip")"
    else
      url "$base/openplan-darwin-x64-baseline.zip"
      sha256 "$(sum "$macos/openplan-darwin-x64-baseline.zip")"
    end
  end

  on_linux do
    if Hardware::CPU.arm?
      url "$base/openplan-linux-arm64.tar.gz"
      sha256 "$(sum "$archives/openplan-linux-arm64.tar.gz")"
    else
      url "$base/openplan-linux-x64-baseline.tar.gz"
      sha256 "$(sum "$archives/openplan-linux-x64-baseline.tar.gz")"
    end
  end

  def install
    bin.install "openplan"
  end
end
FORMULA
cat "$tap/openplan-v2.rb"
