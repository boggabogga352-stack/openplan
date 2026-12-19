import { Provider } from "../../provider.js"
import { openplan } from "../openplan.js"
export type Settings = Provider.SettingsOf<typeof openplan, "system-one">
export const model = Provider.entrypoint(openplan, { api: "system-one" })
