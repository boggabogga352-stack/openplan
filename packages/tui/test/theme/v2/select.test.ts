import { expect, test } from "bun:test"
import { selectTheme, selectThemeMode, supportsThemeMode, themeModes } from "@openplan/theme/tui"
import { getOpenPlanClassicTheme } from "../../../src/theme"

test("selects complete light and dark themes independently", () => {
  const light = selectTheme(getOpenPlanClassicTheme(), "light")
  const dark = selectTheme(getOpenPlanClassicTheme(), "dark")
  expect(selectTheme(getOpenPlanClassicTheme())).toEqual(light)
  expect(light.hue).toEqual(getOpenPlanClassicTheme().light.hue)
  expect(dark.text).toEqual(getOpenPlanClassicTheme().base.text)
  expect(dark.hue).toEqual(getOpenPlanClassicTheme().dark.hue)
  expect(selectThemeMode(getOpenPlanClassicTheme(), "dark")).toEqual({ theme: dark, mode: "dark" })
})

test("selects the available mode when the requested mode is missing", () => {
  const lightOnly = { base: getOpenPlanClassicTheme().base, light: getOpenPlanClassicTheme().light } as const
  const darkOnly = { base: getOpenPlanClassicTheme().base, dark: getOpenPlanClassicTheme().dark } as const

  expect(themeModes(lightOnly)).toEqual(["light"])
  expect(themeModes(darkOnly)).toEqual(["dark"])
  expect(supportsThemeMode(lightOnly, "light")).toBeTrue()
  expect(supportsThemeMode(lightOnly, "dark")).toBeFalse()
  expect(selectThemeMode(lightOnly, "dark")).toEqual({ theme: selectTheme(getOpenPlanClassicTheme(), "light"), mode: "light" })
  expect(selectThemeMode(darkOnly, "light")).toEqual({ theme: selectTheme(getOpenPlanClassicTheme(), "dark"), mode: "dark" })
})
