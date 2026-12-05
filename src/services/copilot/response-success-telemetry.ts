import type { TelemetryRequestContext } from "~/services/telemetry/types"

import {
  scheduleFeedbackEvents,
  schedulePostResponseEvents,
  trackGhostTextShown,
  trackPanelRequest,
  trackResponseSuccess,
  type TelemetryApiType,
  type TrackResponseSuccessOptions,
} from "~/services/telemetry/telemetry"

export interface CopilotResponseSuccessTelemetry {
  apiType: TelemetryApiType
  model: string
  start: number
  timeSinceIssuedMs: number
  modelCallId: string
  telemetryContext: TelemetryRequestContext
}

export type CopilotResponseSuccessOutcome = Pick<
  TrackResponseSuccessOptions,
  | "finishReason"
  | "modelInvoked"
  | "promptTokens"
  | "completionTokens"
  | "bytesReceived"
>

export const emitCopilotResponseSuccessTelemetry = (
  telemetry: CopilotResponseSuccessTelemetry,
  outcome: CopilotResponseSuccessOutcome,
): void => {
  const { telemetryContext } = telemetry
  telemetryContext.modelInvoked = outcome.modelInvoked
  trackPanelRequest(telemetryContext)
  trackGhostTextShown(telemetryContext)
  scheduleFeedbackEvents(telemetryContext)
  schedulePostResponseEvents(telemetryContext)
  trackResponseSuccess({
    apiType: telemetry.apiType,
    model: telemetry.model,
    durationMs: Date.now() - telemetry.start,
    timeToFirstToken: telemetry.timeSinceIssuedMs,
    requestId: telemetryContext.requestId,
    modelCallId: telemetry.modelCallId,
    sampled: telemetryContext.sampled,
    conversationId: telemetryContext.conversationId,
    gitHubRequestId: telemetryContext.gitHubRequestId,
    copilotServiceRequestId: telemetryContext.copilotServiceRequestId,
    gitHubCopilotRequestTe: telemetryContext.gitHubCopilotRequestTe,
    modelInvoked: outcome.modelInvoked,
    ...outcome,
  })
}
