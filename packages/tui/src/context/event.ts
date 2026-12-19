import type { OpenPlanEvent } from "@openplan/client"
import { useClient } from "./client"

type EventMetadata = {
  directory: string | undefined
}
type OpenPlanEventMap = { [Type in OpenPlanEvent["type"]]: Extract<OpenPlanEvent, { type: Type }> }

export function useEvent() {
  const client = useClient()

  function subscribe(handler: (event: OpenPlanEvent, metadata: EventMetadata) => void) {
    return client.event.listen(({ details }) => {
      if (details.type === "server.connected") return
      handler(details, { directory: details.location?.directory })
    })
  }

  function on<T extends OpenPlanEvent["type"]>(
    type: T,
    handler: (event: OpenPlanEventMap[T], metadata: EventMetadata) => void,
  ) {
    return client.event.on(type, (event) => {
      handler(event, { directory: event.location?.directory })
    })
  }

  return {
    subscribe,
    on,
  }
}
