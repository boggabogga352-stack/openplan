export const available = true

export async function resolveBinary() {
  return process.env.OPENPLAN_PTY_BIN || "openplan-pty"
}
