import { ensurePluginRuntime, provides } from "@openplan/plugin/runtime"
import { Plugin, PluginContextProvider, usePlugin } from "@openplan/plugin/tui"
import { ensureRuntimePluginSupport } from "@opentui/solid/runtime-plugin-support/configure"

ensurePluginRuntime()
ensureRuntimePluginSupport({
  additional: {
    "@openplan/plugin/tui": { Plugin, PluginContextProvider, usePlugin },
  },
  preserve: provides,
})
