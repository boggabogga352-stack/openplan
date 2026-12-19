import { Provider } from "../../provider.js"
import { openplan } from "../openplan.js"
export type Settings = Provider.SettingsOf<typeof openplan, "openai-speech">
export const model = Provider.entrypoint(openplan, { api: "openai-speech" })
