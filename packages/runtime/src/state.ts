import { randomUUID } from "node:crypto"

import type { ModelsResponse } from "@copilot-api/core/types/models"

export interface State {
  interactionId: string
  githubToken?: string
  githubTokenSource?: "cli" | "env" | "file"
  userName?: string
  copilotToken?: string
  copilotApiUrl?: string
  copilotTrackingId?: string
  copilotTelemetryEnabled?: boolean
  copilotTelemetryEndpoint?: string
  sku?: string
  organizationList?: Array<string>
  enterpriseList?: Array<number>
  codexAccessToken?: string
  codexRefreshToken?: string
  codexExpiresAt?: number
  codexAccountId?: string

  accountType: string
  models?: ModelsResponse
  vsCodeVersion?: string

  macMachineId?: string
  vsCodeSessionId?: string
  agentHostSessionId?: string
  vsCodeDeviceId: string

  showToken: boolean

  verbose: boolean
  nativeMessages: boolean

  tokenBasedBilling?: boolean

  // Responses belong-retry learnings keyed by identity, model, auth scope
  responsesReplayLearned: Set<string>
}

export const state: State = {
  interactionId: randomUUID(),
  accountType: "individual",
  showToken: false,
  verbose: false,
  nativeMessages: false,
  vsCodeDeviceId: randomUUID(),
  responsesReplayLearned: new Set(),
}
