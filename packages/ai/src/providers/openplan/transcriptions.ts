import { Provider } from "../../provider.js"
import { openplan } from "../openplan.js"
export type Settings = Provider.SettingsOf<typeof openplan, "openai-transcription">
export const model = Provider.entrypoint(openplan, { api: "openai-transcription" })
