import { registerCopilotTokenExchangeHooks } from "@copilot-api/runtime/auth/token"

import {
  invalidateAutoSession,
  resumeAutoSessionDiscoveryAfterRotation,
} from "~/services/copilot/auto-session"
import {
  initTelemetry,
  trackAuthNewToken,
} from "~/services/telemetry/telemetry"

let hooksInitialized = false

export function initCopilotTokenExchangeHooks(): void {
  if (hooksInitialized) return
  registerCopilotTokenExchangeHooks({
    onBeforeMetadataTokenRotated: () => {
      invalidateAutoSession()
    },
    onAfterMetadataTokenRotated: () => {
      resumeAutoSessionDiscoveryAfterRotation()
    },
    onTokenExchanged: ({ token, telemetryEndpoint }) => {
      initTelemetry(token, telemetryEndpoint)
      trackAuthNewToken()
    },
  })
  hooksInitialized = true
}
