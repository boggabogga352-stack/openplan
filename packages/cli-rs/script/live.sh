#!/bin/sh
# Runs openplan-native against the elected openplan background service, as the root `dev:live` does for the
# TypeScript TUI: the dev storage channel, the service's URL, and its private password.
#
# Usage: script/live.sh [openplan-native arguments...]
set -eu

rs=$(cd "$(dirname "$0")/.." && pwd)
server=$(openplan service status)
OPENPLAN_PASSWORD=$(openplan service get password)
OPENPLAN_TUI_CHANNEL=dev
export OPENPLAN_PASSWORD OPENPLAN_TUI_CHANNEL
# Builds from the workspace so cargo reads .cargo/config.toml, then runs in the caller's directory.
(cd "$rs" && cargo build --quiet --bin openplan-native)
exec "$rs/target/debug/openplan-native" "$@" --server "$server"
