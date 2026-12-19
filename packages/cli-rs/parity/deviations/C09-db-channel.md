# C09: the database name in `debug paths`

TypeScript: `databasePath` names the file after the channel embedded at build time (`version.ts`):
`openplan.db` for `latest`, `dev`, `beta`, `next`, and `prod`, else `openplan-<channel>.db`. A build run from
source has channel `local`, so it prints `openplan-local.db`.

Rust: the same rule, `OPENPLAN_DB` and `OPENPLAN_DISABLE_CHANNEL_DB` included, but the channel is read at run
time: `OPENPLAN_CHANNEL`, else `latest`. Without the variable it prints `openplan.db`, the
database of a released client.

Reason: the Rust client has no build channel, and `latest` is the channel whose service and
database it uses by default. The P-CLI scenario `C.1/debug-paths` sets `OPENPLAN_DISABLE_CHANNEL_DB=1` so both
sides print `openplan.db`.
