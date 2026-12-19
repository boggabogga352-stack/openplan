#!/bin/sh
# Launches a packaged OpenPlan (Rune).app with a throwaway HOME and an unreachable --server port
# for a few seconds and fails if it exits early. Verifies headless snapshot rendering first when
# OPENPLAN_RUNE_SMOKE_HEADLESS=1 (for CI runners with no GUI WindowServer session).
#   apps/desktop/scripts/smoke-app.sh "<OpenPlan (Rune).app>"
set -eu

[ "$#" -eq 1 ] || { echo "Usage: $0 <OpenPlan (Rune).app>" >&2; exit 1; }
bundle=$1
seconds=${OPENPLAN_RUNE_SMOKE_SECONDS:-10}
home=$(mktemp -d "${TMPDIR:-/tmp}/openplan-rune-smoke.XXXXXX")
pid=
trap '[ -z "$pid" ] || kill -KILL "$pid" 2>/dev/null || true; rm -rf "$home"' EXIT HUP INT TERM

exe_name=$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "$bundle/Contents/Info.plist" 2>/dev/null || printf 'openplan-desktop')
exe="$bundle/Contents/MacOS/$exe_name"
[ -x "$exe" ] || { echo "Missing executable $exe" >&2; exit 1; }

if [ "${OPENPLAN_RUNE_SMOKE_HEADLESS:-0}" = "1" ]; then
  HOME="$home" "$exe" --server http://127.0.0.1:9 --scene no-server --snap "$home/no-server.png" > "$home/headless.log" 2>&1 || {
    cat "$home/headless.log" >&2 || true
    echo "OpenPlan (Rune) headless snapshot smoke failed" >&2
    exit 1
  }
  [ -s "$home/no-server.png" ] || { echo "Expected non-empty $home/no-server.png" >&2; exit 1; }
  echo "OpenPlan (Rune) rendered headless snapshot from $bundle."
  # Motion audits are excluded per packages/desktop/AGENTS.md ("No tests ... no motion audits").
  # Check the lazy office-engine configuration (or installed sidecar handshake).
  HOME="$home" "$exe" --office-check > "$home/office.log" 2>&1 || {
    cat "$home/office.log" >&2 || true
    echo "OpenPlan (Rune) office-check failed" >&2
    exit 1
  }
  cat "$home/office.log"
  # A panic unwinds and is caught, a panicking thread ends alone (the app relies on both).
  HOME="$home" "$exe" --unwind-check || {
    echo "OpenPlan (Rune) does not unwind a panic as it must" >&2
    exit 1
  }
  exit 0
fi

HOME="$home" "$exe" --server http://127.0.0.1:9 > "$home/output.log" 2>&1 &
pid=$!
sleep "$seconds"
if ! kill -0 "$pid" 2>/dev/null; then
  status=0
  wait "$pid" || status=$?
  pid=
  cat "$home/output.log" >&2 || true
  echo "OpenPlan (Rune) smoke test failed: exited with status $status within $seconds seconds" >&2
  exit 1
fi
kill -TERM "$pid"
waited=0
while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt 10 ]; do
  sleep 1
  waited=$((waited + 1))
done
if kill -0 "$pid" 2>/dev/null; then
  echo "OpenPlan (Rune) was still running 10 seconds after SIGTERM; killed it." >&2
fi
echo "OpenPlan (Rune) ran for $seconds seconds from $bundle."
