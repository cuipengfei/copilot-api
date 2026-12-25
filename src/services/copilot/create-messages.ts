import consola from "consola"
import { randomUUID } from "node:crypto"
import { withoutMessagesSafeguards } from "~/lib/http/messages-safeguards"
import type { State } from "@copilot-api/runtime/state"
import type {
  AnthropicMessagesPayload,
  AnthropicResponse,
} from "~/lib/types/anthropic"
import type { TelemetryRequestContext } from "~/services/telemetry/types"

import {
  trackRequestSent,
  trackResponseError,
  captureStreamResponseModel,
} from "~/services/telemetry/telemetry"
import {
  buildMessagesHeaders,
  getAnthropicEffortForModel,
  prepareMessagesRequest,
  sendWithSignatureRetry,
  type CreateMessagesOptions,
  type EnhancedMessagesPayload,
} from "~/services/copilot/messages-compat"
import {
  emitCopilotResponseSuccessTelemetry,
  type CopilotResponseSuccessTelemetry,
} from "~/services/copilot/response-success-telemetry"

import { copilotBaseUrl } from "@copilot-api/runtime/providers/api-config"
import { logCopilotRateLimits } from "@copilot-api/runtime/providers/copilot-rate-limit"
import { HTTPError } from "~/lib/http/error"
import { attachPremiumInfo, getPremiumInfoFromHeaders } from "~/lib/logger"
import { prepareUpstreamAttempt } from "~/lib/http/request-context"
import { attachResponseHeaders } from "~/lib/response-headers"
import {
  createMockRequestContext,
  extractUpstreamTelemetryHeaders,
} from "~/services/telemetry/mock-values"
import { createResponsesHttpEventStream } from "~/services/responses-http"
import {
  observeCopilotHttpQuota,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"

export type MessagesStream = ReturnType<typeof createResponsesHttpEventStream>
export type CreateMessagesReturn = AnthropicResponse | MessagesStream

export { getAnthropicEffortForModel }
export {
  buildAnthropicBetaHeader,
  hasThinkingDisplayUpdatesBeta,
} from "~/services/copilot/messages-compat"

interface SendMessagesOptions {
  runtime: State
  headers: Record<string, string>
  enhancedPayload: EnhancedMessagesPayload
  clientSignal?: AbortSignal
  model: string
  start: number
  requestId: string | undefined
  modelCallId: string
  telemetryContext: TelemetryRequestContext
}

const sendMessagesWithErrorTelemetry = async ({
  runtime,
  headers,
  enhancedPayload,
  clientSignal,
  model,
  start,
  requestId,
  modelCallId,
  telemetryContext,
}: SendMessagesOptions): Promise<Response> => {
  try {
    return await sendWithSignatureRetry(
      `${copilotBaseUrl(runtime)}/v1/messages`,
      {
        headers,
        enhancedPayload,
        clientSignal,
      },
    )
  } catch (error) {
    if (error instanceof HTTPError) {
      await observeCopilotHttpQuota(error.response, model)
      trackResponseError({
        model,
        apiType: "messages",
        durationMs: Date.now() - start,
        statusCode: error.response.status,
        requestId,
        ...extractUpstreamTelemetryHeaders(error.response.headers),
        modelCallId,
        sampled: telemetryContext.sampled,
        conversationId: telemetryContext.conversationId,
      })
    }
    throw error
  }
}

const createMessagesStream = async function* (
  result: Response,
  telemetry: CopilotResponseSuccessTelemetry,
) {
  try {
    for await (const chunk of createResponsesHttpEventStream(result)) {
      captureStreamResponseModel({
        context: telemetry.telemetryContext,
        chunk,
        apiType: "messages",
      })
      yield chunk
    }
  } finally {
    emitCopilotResponseSuccessTelemetry(telemetry, {
      finishReason: "stream",
      modelInvoked: telemetry.telemetryContext.modelInvoked,
    })
  }
}

/**
 * Send Anthropic messages through Copilot's native /v1/messages endpoint.
 * Shared compatibility preparation preserves thinking blocks and applies
 * model capabilities, payload parameters, and protocol-specific retries.
 */
export const createMessages = async (
  payload: AnthropicMessagesPayload,
  anthropicBetaHeader: string | undefined,
  options: CreateMessagesOptions = {},
): Promise<CreateMessagesReturn> => {
  const runtime = await resolveCopilotRequestRuntime(options.clientSignal)
  if (!runtime.copilotToken) throw new Error("Copilot token not found")
  options.clientSignal?.throwIfAborted()

  const modelCallId = randomUUID()
  const { enhancedPayload, adaptiveThinkingEnabled, betaHeader } =
    prepareMessagesRequest(payload, anthropicBetaHeader, runtime)
  const headers = await buildMessagesHeaders(
    payload,
    options,
    runtime,
    betaHeader,
  )

  // Use the final upstream request ID for telemetry.
  const requestId = headers["X-Request-Id"] ?? headers["x-request-id"]

  const start = Date.now()
  const telemetryContext = createMockRequestContext({
    requestId,
    model: payload.model,
    sessionId: options.sessionId,
    runtime,
  })
  if (adaptiveThinkingEnabled) {
    consola.debug(
      `Adaptive thinking enabled for ${payload.model}, effort: ${getAnthropicEffortForModel(payload.model)}`,
    )
  }

  consola.debug(`<-- model: ${payload.model}`)
  consola.debug("Native Messages API request:", {
    model: payload.model,
    stream: payload.stream,
  })
  prepareUpstreamAttempt(payload.model, undefined, "messages")
  trackRequestSent({ context: telemetryContext, modelCallId })

  const result = await sendMessagesWithErrorTelemetry({
    runtime,
    headers,
    enhancedPayload: withoutMessagesSafeguards(
      enhancedPayload,
    ) as EnhancedMessagesPayload,
    clientSignal: options.clientSignal,
    model: payload.model,
    start,
    requestId,
    modelCallId,
    telemetryContext,
  })

  const timeSinceIssuedMs = Date.now() - start
  logCopilotRateLimits(result.headers)

  Object.assign(
    telemetryContext,
    extractUpstreamTelemetryHeaders(result.headers),
  )
  const telemetry: CopilotResponseSuccessTelemetry = {
    apiType: "messages",
    model: payload.model,
    start,
    timeSinceIssuedMs,
    modelCallId,
    telemetryContext,
  }
  const premium = getPremiumInfoFromHeaders(result.headers)
  if (payload.stream) {
    return attachResponseHeaders(
      attachPremiumInfo(createMessagesStream(result, telemetry), premium),
      result.headers,
    )
  }
  const json = (await result.json()) as AnthropicResponse
  emitCopilotResponseSuccessTelemetry(telemetry, { modelInvoked: json.model })
  return attachResponseHeaders(attachPremiumInfo(json, premium), result.headers)
}
