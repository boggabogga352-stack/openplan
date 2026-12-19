import { expect, test } from "bun:test"
import { Env } from "../src/env"

test("session environment omits server credentials", () => {
  const previousPassword = process.env.OPENPLAN_PASSWORD
  const previousLegacyPassword = process.env.OPENPLAN_SERVER_PASSWORD
  const previousValue = process.env.OPENPLAN_SESSION_ENV_TEST
  process.env.OPENPLAN_PASSWORD = "password"
  process.env.OPENPLAN_SERVER_PASSWORD = "legacy"
  process.env.OPENPLAN_SESSION_ENV_TEST = "included"

  const environment = Env.session()

  if (previousPassword === undefined) delete process.env.OPENPLAN_PASSWORD
  else process.env.OPENPLAN_PASSWORD = previousPassword
  if (previousLegacyPassword === undefined) delete process.env.OPENPLAN_SERVER_PASSWORD
  else process.env.OPENPLAN_SERVER_PASSWORD = previousLegacyPassword
  if (previousValue === undefined) delete process.env.OPENPLAN_SESSION_ENV_TEST
  else process.env.OPENPLAN_SESSION_ENV_TEST = previousValue

  expect(environment.OPENPLAN_PASSWORD).toBeUndefined()
  expect(environment.OPENPLAN_SERVER_PASSWORD).toBeUndefined()
  expect(environment.OPENPLAN_SESSION_ENV_TEST).toBe("included")
})
