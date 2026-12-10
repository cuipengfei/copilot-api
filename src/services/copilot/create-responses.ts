import consola from "consola"
import { createHash, randomUUID } from "node:crypto"

import type { SubagentMarker } from "~/lib/http/subagent"
import type { ResponsesStreamChunk } from "~/lib/http/responses-stream-event"
import type {
  CreateResponsesReturn,
  ResponsesPayload,
  ResponsesResult,
  ResponsesStream,
  ResponsesTransport,
  ResponseStreamEvent,
} from "~/lib/types/responses"
import type { PooledWebSocketRequest } from "~/services/responses-websocket"
import type { TelemetryRequestContext } from "~/services/telemetry/types"

import {
  copilotBaseUrl,
  copilotHeaders,
  copilotWebSocketHeaders,
  prepareForCompact,
  prepareInteractionHeaders,
} from "~/lib/providers/api-config"
import { logAutoSessionSelection } from "~/lib/auto-session"
import { COMPACT_REQUEST, type CompactType } from "~/lib/http/compact"
import {
  getUpstreamTransportConfig,
  isOutputEncryptedContentDisabled,
} from "~/lib/config"
import { getClientVersions } from "~/lib/config/config-store"
import {
  logCopilotQuotaSnapshots,
  logCopilotRateLimits,
} from "~/lib/providers/copilot-rate-limit"
import { HTTPError } from "~/lib/http/error"
import { attachPremiumInfo, getPremiumInfoFromHeaders } from "~/lib/logger"
import { getResponsesContinuationSession } from "~/lib/responses-continuation"
import { setPluginRequestActualModel } from "~/lib/http/request-context"
import { attachResponseHeaders } from "~/lib/response-headers"
import { resolveInitiatorWithSmartAgent } from "~/lib/smart-agent"
import { state } from "~/lib/state"
import {
  createMockRequestContext,
  extractUpstreamTelemetryHeaders,
} from "~/services/telemetry/mock-values"
import {
  createWebSocketUrl,
  ResponsesWebSocketMessageTooLargeError,
} from "~/services/responses-websocket"
import { createContinuableResponsesWebSocketStream } from "~/services/responses-websocket-continuation"
import {
  captureStreamResponseModel,
  trackRequestSent,
  trackResponseError,
} from "~/services/telemetry/telemetry"

import { attachAutoSessionToken } from "~/services/copilot/auto-session-retry"
import { sendResponsesRequestWithReasoningReplay } from "~/services/copilot/responses-compat"
import {
  emitCopilotResponseSuccessTelemetry,
  type CopilotResponseSuccessTelemetry,
} from "~/services/copilot/response-success-telemetry"
import type { CopilotUsage } from "~/lib/token-usage"

export type { CopilotUsage }

import {
  createResponsesErrorServerSentEventChunk,
  createResponsesSafeStream,
  decodeResponsesWebSocketChunk,
  encodePoolKeyPart,
  getResponsesStreamTerminalDisposition,
} from "~/services/responses-websocket-helpers"
import { createResponsesHttpEventStream } from "~/services/responses-http"
import { fetchUpstreamWithLifecycle } from "~/services/upstream-http"

// Copilot can return a generic internal_error for messages above 16 MiB.
export const COPILOT_RESPONSES_WEBSOCKET_MAX_MESSAGE_BYTES = 16 * 1024 * 1024
const COPILOT_RESPONSES_HTTP_MAX_REQUEST_BYTES = 32 * 1024 * 1024
const COPILOT_RESPONSES_MIN_OUTPUT_TOKENS = 16
// Some models reject requests above an image count, earlier turns included,
// with invalid_request_body, which Codex retries with the same input.
const COPILOT_IMAGE_LIMIT_ERROR = /^Exceeded maximum number of images \(\d+\)/u

const normalizeCopilotErrorCode = (
  code: string | null,
  message: string,
): string | null =>
  COPILOT_IMAGE_LIMIT_ERROR.test(message) ? "invalid_prompt" : code

interface ResponsesRequestOptions {
  vision: boolean
  initiator: "agent" | "user"
  subagentMarker?: SubagentMarker | null
  requestId?: string
  sessionId?: string
  compactType?: CompactType
  transport?: ResponsesTransport
  clientSignal?: AbortSignal
  reasoningReplayIdentity?: string
  allowCompactionHttpFallback?: boolean
}

export const createResponses = async (
  payload: ResponsesPayload,
  {
    vision,
    initiator,
    subagentMarker,
    requestId: requestedRequestId,
    sessionId,
    compactType,
    transport = "http",
    clientSignal,
    reasoningReplayIdentity,
    allowCompactionHttpFallback,
  }: ResponsesRequestOptions,
): Promise<CreateResponsesReturn> => {
  if (!state.copilotToken) throw new Error("Copilot token not found")
  clientSignal?.throwIfAborted()

  const modelCallId = randomUUID()

  // Determine X-Initiator value
  const { initiator: effectiveInitiator } =
    await resolveInitiatorWithSmartAgent(initiator)

  // Capture baseUrl alongside the auth headers so fallback never pairs an old
  // token with a refreshed host.
  const baseUrl = copilotBaseUrl(state)
  const headers: Record<string, string> = {
    ...copilotHeaders(state, requestedRequestId, vision),
    "x-initiator": effectiveInitiator,
  }

  prepareInteractionHeaders(sessionId, Boolean(subagentMarker), headers)

  // Extract requestId from already-built headers (do NOT re-generate)
  const requestId = headers["x-request-id"]

  prepareForCompact(headers, compactType)

  const start = Date.now()
  const telemetryContext = createMockRequestContext({
    requestId,
    model: payload.model,
    sessionId,
  })
  trackRequestSent({ context: telemetryContext, modelCallId })

  const upstreamPayload = normalizeResponsesUpstreamPayload(payload)

  consola.debug(`<-- model: ${payload.model}`)

  const effectiveTransport =
    compactType === COMPACT_REQUEST ? "http" : transport

  setPluginRequestActualModel(payload.model)
  if (payload.stream === true && effectiveTransport === "websocket") {
    clientSignal?.throwIfAborted()
    logAutoSessionSelection({
      model: payload.model,
      endpoint: "/responses",
      transport: "websocket",
    })
    const websocketRequest = prepareResponsesWebSocketRequest(
      upstreamPayload,
      headers,
      {
        baseUrl,
        requestId,
        subagentMarker,
      },
    )
    // A client-supplied parent may refer to history only the socket can see.
    const canFallBack =
      allowCompactionHttpFallback
      && upstreamPayload.previous_response_id == null
    const stream = createPooledResponsesWebSocketStream(
      websocketRequest,
      clientSignal,
      getResponsesContinuationSession(),
      canFallBack ?
        () =>
          streamOversizedCompactionOverHttp(
            baseUrl,
            upstreamPayload,
            headers,
            clientSignal,
          )
      : undefined,
    )
    return stream
  }

  return await createHttpResponses(baseUrl, upstreamPayload, headers, {
    modelCallId,
    start,
    telemetryContext,
    clientSignal,
    reasoningReplayIdentity,
  })
}

const normalizeResponsesUpstreamPayload = (
  payload: ResponsesPayload,
): ResponsesPayload => {
  // service_tier is not supported by github copilot
  payload.service_tier = undefined
  const upstreamPayload = omitUnsupportedCopilotInclude(payload)
  const maxOutputTokens = upstreamPayload.max_output_tokens
  if (
    typeof maxOutputTokens === "number"
    && Number.isInteger(maxOutputTokens)
    && maxOutputTokens > 0
    && maxOutputTokens < COPILOT_RESPONSES_MIN_OUTPUT_TOKENS
  ) {
    return {
      ...upstreamPayload,
      max_output_tokens: COPILOT_RESPONSES_MIN_OUTPUT_TOKENS,
    }
  }
  return upstreamPayload
}

const omitUnsupportedCopilotInclude = (
  payload: ResponsesPayload,
): ResponsesPayload => {
  if (
    !payload.include?.includes("output.encrypted_content")
    || !isOutputEncryptedContentDisabled(payload.model)
  ) {
    return payload
  }

  const include = payload.include.filter(
    (item) => item !== "output.encrypted_content",
  )
  const upstreamPayload = { ...payload }
  if (include.length === 0) {
    delete upstreamPayload.include
  } else {
    upstreamPayload.include = include
  }
  return upstreamPayload
}

interface ResponsesHttpContext {
  modelCallId: string
  start: number
  telemetryContext: TelemetryRequestContext
  clientSignal?: AbortSignal
  reasoningReplayIdentity?: string
}

interface ResponsesErrorTelemetryMeta {
  model: string
  start: number
  modelCallId: string
  telemetryContext: TelemetryRequestContext
}

const recordResponsesError = (
  errorResponse: Response,
  { model, start, modelCallId, telemetryContext }: ResponsesErrorTelemetryMeta,
): void => {
  Object.assign(
    telemetryContext,
    extractUpstreamTelemetryHeaders(errorResponse.headers),
  )
  consola.error("Failed to create responses", errorResponse)
  trackResponseError({
    apiType: "responses",
    model,
    durationMs: Date.now() - start,
    statusCode: errorResponse.status,
    requestId: telemetryContext.requestId,
    modelCallId,
    sampled: telemetryContext.sampled,
    conversationId: telemetryContext.conversationId,
    gitHubRequestId: telemetryContext.gitHubRequestId,
    copilotServiceRequestId: telemetryContext.copilotServiceRequestId,
    gitHubCopilotRequestTe: telemetryContext.gitHubCopilotRequestTe,
  })
}

const createResponsesHttpStream = async function* (
  response: Response,
  telemetry: CopilotResponseSuccessTelemetry,
) {
  try {
    for await (const chunk of createResponsesSafeStream(
      createResponsesHttpEventStream(response),
    )) {
      captureStreamResponseModel({
        context: telemetry.telemetryContext,
        chunk,
        apiType: "responses",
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

const createHttpResponses = async (
  baseUrl: string,
  payload: ResponsesPayload,
  headers: Record<string, string>,
  {
    modelCallId,
    start,
    telemetryContext,
    clientSignal,
    reasoningReplayIdentity,
  }: ResponsesHttpContext,
): Promise<CreateResponsesReturn> => {
  // Discount session tokens only apply to HTTP, never WebSocket requests.
  await attachAutoSessionToken(headers, payload.model, "/responses")
  const url = `${baseUrl}/responses`
  const transportConfig = getUpstreamTransportConfig()
  const errorTelemetry: ResponsesErrorTelemetryMeta = {
    model: payload.model,
    start,
    modelCallId,
    telemetryContext,
  }

  let response: Response
  try {
    response = await sendResponsesRequestWithReasoningReplay(url, {
      payload,
      headers,
      clientSignal,
      transportConfig,
      reasoningReplayIdentity,
    })
  } catch (error) {
    if (error instanceof HTTPError) {
      recordResponsesError(error.response, errorTelemetry)
    }
    throw error
  }
  Object.assign(
    telemetryContext,
    extractUpstreamTelemetryHeaders(response.headers),
  )
  if (!response.ok) {
    recordResponsesError(response, errorTelemetry)
    throw new HTTPError("Failed to create responses", response)
  }

  const successTelemetry: CopilotResponseSuccessTelemetry = {
    apiType: "responses",
    ...errorTelemetry,
    timeSinceIssuedMs: Date.now() - start,
  }
  const premium = getPremiumInfoFromHeaders(response.headers)

  if (payload.stream) {
    return attachResponseHeaders(
      attachPremiumInfo(
        createResponsesHttpStream(response, successTelemetry),
        premium,
      ),
      response.headers,
    )
  }

  const result = (await response.json()) as ResponsesResult
  const finishReason = result.incomplete_details?.reason ?? "stop"
  const serialized = JSON.stringify(result)
  emitCopilotResponseSuccessTelemetry(successTelemetry, {
    finishReason,
    promptTokens: result.usage?.input_tokens,
    completionTokens: result.usage?.output_tokens,
    bytesReceived: serialized.length,
    modelInvoked: result.model,
  })
  return attachResponseHeaders(
    attachPremiumInfo(result, premium),
    response.headers,
  )
}

const fetchHttpResponses = async (
  baseUrl: string,
  body: string,
  headers: Record<string, string>,
  clientSignal?: AbortSignal,
): Promise<Response> => {
  const transportConfig = getUpstreamTransportConfig()
  const response = await fetchUpstreamWithLifecycle(
    `${baseUrl}/responses`,
    {
      method: "POST",
      headers,
      body,
    },
    {
      clientSignal,
      headersTimeoutMs: transportConfig.headersTimeoutMs,
      streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
    },
  )

  logCopilotRateLimits(response.headers)
  return response
}

const streamOversizedCompactionOverHttp = async function* (
  baseUrl: string,
  payload: ResponsesPayload,
  headers: Record<string, string>,
  clientSignal?: AbortSignal,
): ResponsesStream {
  const body = JSON.stringify(payload)
  if (Buffer.byteLength(body) > COPILOT_RESPONSES_HTTP_MAX_REQUEST_BYTES) {
    yield createResponsesErrorServerSentEventChunk(
      "The Responses compaction request exceeds the 32.0 MiB GitHub Copilot HTTP limit. Reduce the conversation size or start a new one.",
      "context_length_exceeded",
    )
    return
  }

  const response = await fetchHttpResponses(
    baseUrl,
    body,
    headers,
    clientSignal,
  )
  if (response.ok) {
    yield* createResponsesHttpEventStream(response)
    return
  }

  const text = (await response.text()).trim()
  let error: { code?: unknown; message?: unknown } | undefined
  try {
    error = (JSON.parse(text) as { error?: typeof error } | null)?.error
  } catch {
    // Copilot may return a plain-text error.
  }
  const message =
    (typeof error?.message === "string" && error.message.trim())
    || text
    || `Copilot Responses compaction failed (HTTP ${response.status}).`
  // HTTP 413 always indicates an oversized request; normalize unknown upstream
  // codes (such as request_too_large) so clients do not retry the same body.
  const code =
    response.status === 413 ?
      "context_length_exceeded"
    : normalizeCopilotErrorCode(
        (typeof error?.code === "string" && error.code.trim()) || null,
        message,
      )
  consola.warn(
    `Copilot Responses compaction HTTP fallback failed (status=${response.status}, code=${code ?? "none"})`,
  )
  yield createResponsesErrorServerSentEventChunk(message, code)
}

type ResponsesWebSocketPayload = ResponsesPayload & {
  type: "response.create"
  initiator: "agent" | "user"
}

type ResponsesWebSocketRequest =
  PooledWebSocketRequest<ResponsesWebSocketPayload>

export const prepareResponsesWebSocketRequest = (
  payload: ResponsesPayload,
  preparedHeaders: Record<string, string>,
  options: {
    baseUrl?: string
    requestId: string
    subagentMarker?: SubagentMarker | null
  },
): ResponsesWebSocketRequest => {
  const initiator = getResponsesWebSocketInitiator(preparedHeaders)

  return {
    headers: copilotWebSocketHeaders(preparedHeaders),
    poolKey: buildResponsesWebSocketPoolKey(payload, options),
    payload: buildResponsesWebSocketPayload(payload, initiator),
    url: buildResponsesWebSocketUrl(options.baseUrl ?? copilotBaseUrl(state)),
  }
}

export const buildResponsesWebSocketPoolKey = (
  payload: ResponsesPayload,
  {
    requestId,
    subagentMarker,
  }: {
    requestId: string
    subagentMarker?: SubagentMarker | null
  },
): string => {
  const tokenFingerprint =
    state.copilotToken ?
      createHash("sha256").update(state.copilotToken).digest("hex").slice(0, 16)
    : "missing-token"
  const subagentKey =
    subagentMarker ?
      [
        subagentMarker.session_id,
        subagentMarker.agent_id,
        subagentMarker.agent_type,
      ].join(":")
    : "main"

  const { vsCode, copilotChat } = getClientVersions()

  return [
    tokenFingerprint,
    payload.model,
    requestId,
    subagentKey,
    vsCode,
    copilotChat,
  ]
    .map(encodePoolKeyPart)
    .join("|")
}

export const getResponsesWebSocketInitiator = (
  preparedHeaders: Record<string, string>,
): "agent" | "user" => {
  const initiator = getHeaderValue(preparedHeaders, "x-initiator")
  return initiator?.toLowerCase() === "agent" ? "agent" : "user"
}

const createPooledResponsesWebSocketStream = (
  request: ResponsesWebSocketRequest,
  clientSignal?: AbortSignal,
  continuationSession?: string,
  httpFallback?: () => ResponsesStream,
): ResponsesStream =>
  createResponsesSafeStream(
    streamWithCompactionHttpFallback(
      createContinuableResponsesWebSocketStream(
        request,
        {
          ...getResponsesWebSocketOptions(),
        },
        {
          sessionId: continuationSession,
          clientSignal,
        },
      ),
      clientSignal,
      httpFallback,
    ),
    { signal: clientSignal },
  )

const getResponsesWebSocketOptions = () => {
  const transportConfig = getUpstreamTransportConfig()
  return {
    createChunk: createResponsesWebSocketStreamChunk,
    maxBufferedBytes: transportConfig.websocketMaxBufferedBytes,
    maxBufferedMessages: transportConfig.websocketMaxBufferedMessages,
    maxMessageBytes: COPILOT_RESPONSES_WEBSOCKET_MAX_MESSAGE_BYTES,
    getTerminalDisposition: getResponsesStreamTerminalDisposition,
    openErrorMessage: "Failed to create responses websocket",
    openTimeoutMs: transportConfig.websocketOpenTimeoutMs,
    poolIdleTimeoutMs: transportConfig.websocketPoolIdleTimeoutMs,
    streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
    streamErrorMessage:
      "Upstream connection lost, Responses websocket stream error",
    terminalChunkMissingMessage:
      "Responses websocket ended without a terminal response, retry your request.",
  }
}

const streamWithCompactionHttpFallback = async function* (
  source: ResponsesStream,
  clientSignal?: AbortSignal,
  httpFallback?: () => ResponsesStream,
): ResponsesStream {
  if (clientSignal?.aborted) return
  try {
    yield* source
  } catch (error) {
    if (
      !httpFallback
      || !(error instanceof ResponsesWebSocketMessageTooLargeError)
    ) {
      throw error
    }
    if (clientSignal?.aborted) return
    consola.debug(
      "Copilot Responses compaction message exceeded WebSocket limit; falling back to HTTP",
    )
    yield* httpFallback()
  }
}

export const buildResponsesWebSocketPayload = (
  payload: ResponsesPayload,
  initiator: "agent" | "user",
): ResponsesWebSocketPayload => {
  const websocketPayload: ResponsesWebSocketPayload = {
    ...payload,
    type: "response.create",
    initiator,
  }

  delete websocketPayload.stream
  delete websocketPayload["background"]
  delete websocketPayload.service_tier

  return websocketPayload
}

export const buildResponsesWebSocketUrl = (baseUrl: string): string => {
  return createWebSocketUrl(`${baseUrl.replace(/\/+$/u, "")}/responses`)
}

const getHeaderValue = (
  headers: Record<string, string>,
  headerName: string,
): string | undefined => {
  const normalizedHeaderName = headerName.toLowerCase()
  const match = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === normalizedHeaderName,
  )

  return match?.[1]
}

export const createResponsesWebSocketStreamChunk = (
  data: string,
): ResponsesStreamChunk =>
  decodeResponsesWebSocketChunk(data, normalizeCopilotWebSocketEvent)

const normalizeCopilotWebSocketEvent = (
  event: ResponseStreamEvent,
): boolean => {
  if (event.type === "response.completed") {
    logCopilotQuotaSnapshots(event.copilot_quota_snapshots)
  }
  if (event.type !== "error" || !event.error) return false

  consola.warn("Copilot responses websocket stream error:", event.error)
  event.error.code = normalizeCopilotErrorCode(
    event.error.code,
    event.error.message,
  )
  event.code = event.error.code
  event.message = event.error.message
  return true
}
