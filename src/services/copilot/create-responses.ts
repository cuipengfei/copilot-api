import consola from "consola"
import { createHash, randomUUID } from "node:crypto"

import type { SubagentMarker } from "@copilot-api/runtime/http/subagent"
import {
  decodedResponsesEvent,
  readResponsesStreamEvent,
  type ResponsesStreamChunk,
} from "~/lib/http/responses-stream-event"
import type {
  CreateResponsesReturn,
  ResponseInputItem,
  ResponsesPayload,
  ResponsesResult,
  ResponsesStream,
  ResponsesTransport,
  ResponseStreamEvent,
} from "~/lib/types/responses"
import type {
  PooledWebSocketRequest,
  PooledWebSocketStreamOptions,
} from "~/services/responses-websocket"
import type { TelemetryRequestContext } from "~/services/telemetry/types"

import {
  copilotBaseUrl,
  copilotHeaders,
  copilotWebSocketHeaders,
  prepareForCompact,
  prepareInteractionHeaders,
} from "@copilot-api/runtime/providers/api-config"
import { logAutoSessionSelection } from "~/services/copilot/auto-session"
import {
  COMPACT_REQUEST,
  type CompactType,
} from "@copilot-api/runtime/http/compact"
import {
  getConfig,
  getUpstreamTransportConfig,
  isOutputEncryptedContentDisabled,
  type UpstreamTransportConfig,
} from "@copilot-api/runtime/config"
import { getClientVersions } from "@copilot-api/runtime/config/config-store"
import {
  logCopilotQuotaSnapshots,
  logCopilotRateLimits,
} from "@copilot-api/runtime/providers/copilot-rate-limit"
import { HTTPError } from "~/lib/http/error"
import { attachPremiumInfo, getPremiumInfoFromHeaders } from "~/lib/logger"
import { getResponsesContinuationSession } from "~/lib/responses-continuation"
import { prepareUpstreamAttempt } from "~/lib/http/request-context"
import { getRequestOAuthSessionAccount } from "~/lib/auth/oauth-session-account"
import { attachResponseHeaders } from "~/lib/response-headers"
import { hasTerminalCompactionTrigger } from "~/lib/utils"
import { state, type State } from "@copilot-api/runtime/state"
import {
  discardCopilotAttachments,
  discardRejectedCopilotChatAttachments,
  getSentCopilotResponsesAttachments,
  hasChangedCopilotAttachments,
  isRejectedCopilotAttachmentError,
  prepareCopilotResponsesAttachments,
  type PreparedCopilotAttachments,
  type PreparedResponsesAttachments,
} from "~/services/copilot/chat-attachments"
import {
  getCopilotQuotaCredential,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"
import {
  observeHttpQuota,
  observeResponsesQuota,
  type UpstreamQuotaCredential,
} from "~/lib/providers/upstream-quota-cooldown"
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
  isTelemetrySampled,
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

// Copilot rejects replayed item IDs and encrypted_content about a month after
// issuing them, or when another account issued them, and clients resend the
// same history on every retry.
const COPILOT_REJECTED_INPUT_ITEM_ERROR =
  /^input item (?:ID )?does not belong to this connection/u
const COPILOT_REJECTED_INPUT_ITEM_HINT =
  "Copilot no longer accepts earlier items in this conversation, for example after about 30 days or an account switch. Run /compact, then retry."
// These items exist only as Copilot ciphertext.
const COPILOT_CIPHERTEXT_INPUT_ITEM_TYPES = new Set(["reasoning", "compaction"])

// Codex trims history during compaction only for context_length_exceeded.
// Other invalid_request_body errors must not cause history to be discarded.
const isContextOverflow = (code: unknown, message: string) =>
  code === "invalid_request_body"
  && /^Your input exceeds the context window of this model\b/iu.test(message)

const normalizeCopilotErrorCode = (
  code: string | null,
  message: string,
): string | null => {
  if (isContextOverflow(code, message)) return "context_length_exceeded"
  return COPILOT_IMAGE_LIMIT_ERROR.test(message) ? "invalid_prompt" : code
}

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
  // Keep credentials, host, models, and account metadata fixed across uploads and retries.
  const runtime = structuredClone(
    await resolveCopilotRequestRuntime(clientSignal),
  )
  if (!runtime.copilotToken) throw new Error("Copilot token not found")
  clientSignal?.throwIfAborted()

  const modelCallId = randomUUID()

  // Capture baseUrl alongside the auth headers so fallback never pairs an old
  // token with a refreshed host.
  const baseUrl = copilotBaseUrl(runtime)
  const headers: Record<string, string> = {
    ...copilotHeaders(runtime, requestedRequestId, vision),
    "x-initiator": initiator,
  }

  prepareInteractionHeaders(sessionId, Boolean(subagentMarker), headers)

  // Extract requestId from already-built headers (do NOT re-generate)
  const requestId =
    getHeaderValue(headers, "x-request-id")
    ?? requestedRequestId
    ?? getHeaderValue(headers, "x-opencode-session-id")
    ?? sessionId
    ?? getHeaderValue(headers, "x-session-id")
    ?? randomUUID()

  prepareForCompact(headers, compactType)

  const start = Date.now()
  const telemetryContext = createMockRequestContext({
    requestId,
    model: payload.model,
    sessionId,
    runtime,
  })
  trackRequestSent({ context: telemetryContext, modelCallId })

  const upstreamPayload = normalizeResponsesUpstreamPayload(payload)

  const effectiveTransport =
    compactType === COMPACT_REQUEST ? "http" : transport
  // Only an explicit compaction can replace the discarded state with a new summary.
  const isCompaction =
    compactType === COMPACT_REQUEST
    || hasTerminalCompactionTrigger(upstreamPayload)

  prepareUpstreamAttempt(
    payload.model,
    undefined,
    "responses",
    payload.stream ? effectiveTransport : "http",
  )
  const transportConfig = { ...getUpstreamTransportConfig() }
  const accountId = await getRequestOAuthSessionAccount("github-copilot")
  const quotaCredential = await getCopilotQuotaCredential(payload.model)
  // Select the HTTP session before uploads can switch the process-global account.
  if (payload.stream !== true || effectiveTransport !== "websocket") {
    await attachAutoSessionToken(
      headers,
      upstreamPayload.model,
      "/responses",
      runtime,
    )
  }
  const prepareAttachments = (attachmentPayload = upstreamPayload) =>
    prepareCopilotResponsesAttachments(attachmentPayload, {
      baseUrl,
      runtime,
      accountId,
      timeoutMs: transportConfig.headersTimeoutMs,
      clientSignal,
    })
  const preparedAttachments =
    vision && getConfig().useCopilotResponsesImageUploads === true ?
      await prepareAttachments()
    : undefined
  const outgoingPayload = preparedAttachments?.payload ?? upstreamPayload

  consola.debug(`<-- model: ${payload.model}`)
  if (payload.stream === true && effectiveTransport === "websocket") {
    clientSignal?.throwIfAborted()
    logAutoSessionSelection({
      model: payload.model,
      endpoint: "/responses",
      transport: "websocket",
    })
    // A client-supplied parent may refer to history only the socket can see.
    const canFallBack =
      allowCompactionHttpFallback
      && upstreamPayload.previous_response_id == null
    const continuationSession = getResponsesContinuationSession()
    let sentPayload: ResponsesPayload | undefined
    const onSentPayload =
      preparedAttachments ?
        (sent: ResponsesPayload | undefined) => {
          sentPayload = sent
        }
      : undefined
    const websocketRequest = prepareResponsesWebSocketRequest(
      outgoingPayload,
      headers,
      {
        baseUrl,
        copilotToken: runtime.copilotToken,
        requestId,
        subagentMarker,
      },
    )
    const websocketOptions = getResponsesWebSocketOptions(transportConfig)
    let retryOnRejectedInput = isCompaction
    let attachmentPayload = upstreamPayload
    const createStream = (streamPayload: ResponsesPayload) =>
      createPooledResponsesWebSocketStream(
        {
          ...websocketRequest,
          payload: buildResponsesWebSocketPayload(
            streamPayload,
            websocketRequest.payload.initiator,
          ),
          onSentPayload,
        },
        websocketOptions,
        clientSignal,
        continuationSession,
        canFallBack ?
          () =>
            streamOversizedCompactionOverHttp(
              baseUrl,
              streamPayload,
              headers,
              clientSignal,
              onSentPayload,
              transportConfig,
              quotaCredential,
            )
        : undefined,
      )
    const createAttemptStream = (streamPayload: ResponsesPayload) => {
      const source = createStream(streamPayload)
      return isCompaction ?
          retryRejectedInputItemState(
            source,
            () => {
              if (!retryOnRejectedInput) return undefined
              const retryPayload = omitCopilotInputItemState(streamPayload)
              if (!retryPayload) return undefined
              retryOnRejectedInput = false
              attachmentPayload =
                omitCopilotInputItemState(attachmentPayload)
                ?? attachmentPayload
              return createStream(retryPayload)
            },
            clientSignal,
          )
        : hintRejectedInputItemState(source)
    }
    const source = createAttemptStream(outgoingPayload)
    const stream =
      preparedAttachments ?
        retryRejectedAttachmentStream(
          source,
          () =>
            getSentCopilotResponsesAttachments(
              preparedAttachments,
              sentPayload,
            ),
          async (rejected) => {
            if (!(await discardCopilotAttachments(rejected))) return undefined
            const retried = await prepareAttachments(attachmentPayload)
            if (!hasChangedCopilotAttachments(rejected, retried)) {
              return undefined
            }
            return createAttemptStream(retried?.payload ?? attachmentPayload)
          },
          clientSignal,
        )
      : source
    return quotaCredential ?
        observeResponsesQuota(stream, quotaCredential)
      : stream
  }

  return await createHttpResponses(
    baseUrl,
    outgoingPayload,
    headers,
    {
      modelCallId,
      start,
      telemetryContext,
      clientSignal,
      reasoningReplayIdentity,
      runtime,
      transportConfig,
      quotaCredential,
    },
    {
      retryOnRejectedInput: isCompaction,
      hintRejectedInputItems: !isCompaction,
      retryOnAttachmentFailure:
        preparedAttachments ?
          {
            originalPayload: upstreamPayload,
            prepared: preparedAttachments,
            reprepare: prepareAttachments,
          }
        : undefined,
    },
  )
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

// Keeps the visible history, so the rest of the conversation still applies.
const omitCopilotInputItemState = (
  payload: ResponsesPayload,
): ResponsesPayload | undefined => {
  if (!Array.isArray(payload.input)) return undefined

  let changed = false
  const input: Array<ResponseInputItem> = []
  for (const item of payload.input) {
    if (
      typeof item.type === "string"
      && COPILOT_CIPHERTEXT_INPUT_ITEM_TYPES.has(item.type)
    ) {
      changed = true
      continue
    }
    if (
      !Object.hasOwn(item, "id")
      && !Object.hasOwn(item, "encrypted_content")
    ) {
      input.push(item)
      continue
    }

    const stripped: Record<string, unknown> = { ...item }
    delete stripped.id
    delete stripped.encrypted_content
    input.push(stripped)
    changed = true
  }

  return changed ? { ...payload, input } : undefined
}

const isRejectedInputItemMessage = (message: unknown): message is string =>
  typeof message === "string" && COPILOT_REJECTED_INPUT_ITEM_ERROR.test(message)

const withRejectedInputItemHint = (message: string): string =>
  `${message.replace(/[.\s]+$/u, "")}. ${COPILOT_REJECTED_INPUT_ITEM_HINT}`

const isRejectedInputItemChunk = (chunk: ResponsesStreamChunk): boolean => {
  if (chunk.event !== "error") return false
  try {
    const event = readResponsesStreamEvent(chunk)
    return (
      event?.type === "error"
      && isRejectedInputItemMessage(event.error?.message ?? event.message)
    )
  } catch {
    return false
  }
}

interface CopilotBadRequestBody {
  [key: string]: unknown
  error: { [key: string]: unknown; message: string; code?: unknown }
}

const readBadRequestBody = async (
  response: Response,
): Promise<CopilotBadRequestBody | undefined> => {
  if (response.status !== 400 && response.status !== 401) return undefined
  try {
    const body = (await response.clone().json()) as {
      error?: { message?: unknown }
    } | null
    return typeof body?.error?.message === "string" ?
        (body as CopilotBadRequestBody)
      : undefined
  } catch {
    return undefined
  }
}

const normalizeBadRequest = async (
  response: Response,
  body: CopilotBadRequestBody | undefined,
  hintRejectedItems: boolean,
): Promise<Response> => {
  if (!body) return response
  const { code, message } = body.error
  if (response.status === 400 && isContextOverflow(code, message)) {
    body.error.code = "context_length_exceeded"
  } else if (hintRejectedItems && isRejectedInputItemMessage(message)) {
    body.error.message = withRejectedInputItemHint(message)
  } else {
    return response
  }

  await response.body?.cancel().catch(() => {})
  const headers = new Headers(response.headers)
  headers.delete("content-encoding")
  headers.delete("content-length")
  return new Response(JSON.stringify(body), {
    headers,
    status: response.status,
    statusText: response.statusText,
  })
}

const addRejectedInputItemHint = (
  chunk: ResponsesStreamChunk,
): ResponsesStreamChunk => {
  const event = readResponsesStreamEvent(chunk)
  if (event?.type !== "error") return chunk
  const message = withRejectedInputItemHint(
    event.error?.message ?? event.message,
  )
  const hinted = {
    ...event,
    message,
    ...(event.error ? { error: { ...event.error, message } } : {}),
  }
  return {
    ...chunk,
    data: JSON.stringify(hinted),
    [decodedResponsesEvent]: hinted,
  }
}

// A normal turn keeps Copilot's rejection and says how to recover from it.
const hintRejectedInputItemState = async function* (
  source: ResponsesStream,
): ResponsesStream {
  for await (const chunk of source) {
    yield isRejectedInputItemChunk(chunk) ?
      addRejectedInputItemHint(chunk)
    : chunk
  }
}

const warnRejectedInputItemStateRetry = () => {
  consola.warn(
    "Copilot rejected replayed input item state; retrying once without item IDs, encrypted content, reasoning, and compaction items",
  )
}

const warnRejectedAttachmentRetry = () => {
  consola.warn(
    "Copilot rejected cached Responses image attachment; retrying once",
  )
}

const isRejectedAttachmentChunk = (chunk: ResponsesStreamChunk): boolean => {
  if (chunk.event !== "error" && chunk.event !== "response.failed") return false
  try {
    const event = readResponsesStreamEvent(chunk)
    if (event?.type === "error") {
      return isRejectedCopilotAttachmentError(
        `${event.error?.code ?? event.code ?? ""} ${event.error?.message ?? event.message ?? ""}`,
      )
    }
    if (event?.type === "response.failed") {
      return isRejectedCopilotAttachmentError(
        `${event.response?.error?.code ?? ""} ${event.response?.error?.message ?? ""}`,
      )
    }
    return false
  } catch {
    return false
  }
}

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === "AbortError"

const retryRejectedAttachmentStream = async function* (
  source: ResponsesStream,
  getSentAttachments: () => PreparedCopilotAttachments | undefined,
  createRetry: (
    rejected: PreparedCopilotAttachments,
  ) => Promise<ResponsesStream | undefined>,
  clientSignal?: AbortSignal,
): ResponsesStream {
  let rejectedChunk: ResponsesStreamChunk | undefined
  let rejected: PreparedCopilotAttachments | undefined
  let first = true
  for await (const chunk of source) {
    const sent =
      isRejectedAttachmentChunk(chunk) ? getSentAttachments() : undefined
    if (first) {
      first = false
      if (!clientSignal?.aborted && sent) {
        rejectedChunk = chunk
        rejected = sent
        // Leaving the loop releases the failed socket before discarding and retrying.
        break
      }
    } else if (sent) {
      await discardCopilotAttachments(sent)
    }
    yield chunk
  }
  if (!rejectedChunk || !rejected) return

  let retry: ResponsesStream | undefined
  try {
    retry = clientSignal?.aborted ? undefined : await createRetry(rejected)
  } catch (error) {
    if (clientSignal?.aborted || isAbortError(error)) return
    consola.debug("Could not retry Copilot Responses attachments:", error)
  }
  if (clientSignal?.aborted) return
  if (!retry) {
    yield rejectedChunk
    return
  }

  warnRejectedAttachmentRetry()
  yield* retry
}

// Copilot reports the rejection as the first event, before any output.
const retryRejectedInputItemState = async function* (
  source: ResponsesStream,
  createRetry: () => ResponsesStream | undefined,
  clientSignal?: AbortSignal,
): ResponsesStream {
  let retry: ResponsesStream | undefined
  let first = true
  for await (const chunk of source) {
    if (first) {
      first = false
      if (!clientSignal?.aborted && isRejectedInputItemChunk(chunk)) {
        retry = createRetry()
        // Leaving the loop releases the failed socket before the retry starts.
        if (retry) break
      }
    }
    yield chunk
  }
  if (!retry) return

  warnRejectedInputItemStateRetry()
  yield* retry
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
  runtime: State
  transportConfig: Required<UpstreamTransportConfig>
  quotaCredential?: UpstreamQuotaCredential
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
    for await (const chunk of createCopilotHttpEventStream(response)) {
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

interface HttpAttachmentRetryOptions {
  originalPayload: ResponsesPayload
  prepared: PreparedResponsesAttachments
  reprepare: (
    payload: ResponsesPayload,
  ) => Promise<PreparedResponsesAttachments | undefined>
}

const createHttpResponses = async (
  baseUrl: string,
  payload: ResponsesPayload,
  headers: Record<string, string>,
  context: ResponsesHttpContext,
  options: {
    retryOnRejectedInput: boolean
    hintRejectedInputItems?: boolean
    retryOnAttachmentFailure?: HttpAttachmentRetryOptions
  },
): Promise<CreateResponsesReturn> => {
  const {
    modelCallId,
    start,
    telemetryContext,
    clientSignal,
    reasoningReplayIdentity,
    transportConfig,
    quotaCredential,
  } = context
  const url = `${baseUrl}/responses`
  const errorTelemetry: ResponsesErrorTelemetryMeta = {
    model: payload.model,
    start,
    modelCallId,
    telemetryContext,
  }

  let response: Response
  try {
    // Compaction owns the full-state retry; keep the first input intact.
    response = await sendResponsesRequestWithReasoningReplay(url, {
      payload,
      headers,
      clientSignal,
      transportConfig,
      reasoningReplayIdentity,
      allowReasoningReplay: !options.retryOnRejectedInput,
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
    if (quotaCredential) await observeHttpQuota(quotaCredential, response)
    const attachmentRetry = options.retryOnAttachmentFailure
    const sent =
      attachmentRetry && !clientSignal?.aborted ?
        getSentCopilotResponsesAttachments(attachmentRetry.prepared, payload)
      : undefined
    if (
      attachmentRetry
      && sent
      && (await discardRejectedCopilotChatAttachments(response, sent))
    ) {
      const retried = await attachmentRetry.reprepare(
        attachmentRetry.originalPayload,
      )
      if (hasChangedCopilotAttachments(sent, retried)) {
        await response.body?.cancel().catch(() => {})
        warnRejectedAttachmentRetry()
        return await createHttpResponses(
          baseUrl,
          retried?.payload ?? attachmentRetry.originalPayload,
          headers,
          context,
          { ...options, retryOnAttachmentFailure: undefined },
        )
      }
    }
    const badRequest = await readBadRequestBody(response)
    const retryPayload =
      (
        options.retryOnRejectedInput
        && !clientSignal?.aborted
        && isRejectedInputItemMessage(badRequest?.error.message)
      ) ?
        omitCopilotInputItemState(payload)
      : undefined
    if (retryPayload) {
      await response.body?.cancel()
      warnRejectedInputItemStateRetry()
      return await createHttpResponses(
        baseUrl,
        retryPayload,
        headers,
        context,
        {
          ...options,
          retryOnRejectedInput: false,
          retryOnAttachmentFailure:
            options.retryOnAttachmentFailure ?
              {
                ...options.retryOnAttachmentFailure,
                originalPayload:
                  omitCopilotInputItemState(
                    options.retryOnAttachmentFailure.originalPayload,
                  ) ?? options.retryOnAttachmentFailure.originalPayload,
              }
            : undefined,
        },
      )
    }
    recordResponsesError(response, errorTelemetry)
    throw new HTTPError(
      "Failed to create responses",
      await normalizeBadRequest(
        response,
        badRequest,
        options.hintRejectedInputItems === true,
      ),
    )
  }

  const successTelemetry: CopilotResponseSuccessTelemetry = {
    apiType: "responses",
    ...errorTelemetry,
    timeSinceIssuedMs: Date.now() - start,
  }
  const premium = getPremiumInfoFromHeaders(response.headers)

  if (payload.stream) {
    const source = createResponsesHttpStream(response, successTelemetry)
    return attachResponseHeaders(
      attachPremiumInfo(
        createResponsesSafeStream(
          quotaCredential ?
            observeResponsesQuota(source, quotaCredential)
          : source,
          { signal: clientSignal },
        ),
        premium,
      ),
      response.headers,
    )
  }

  const result = (await response.json()) as ResponsesResult
  const finishReason = result.incomplete_details?.reason ?? "stop"
  emitCopilotResponseSuccessTelemetry(successTelemetry, {
    finishReason,
    promptTokens: result.usage?.input_tokens,
    completionTokens: result.usage?.output_tokens,
    bytesReceived:
      isTelemetrySampled(successTelemetry.telemetryContext) ?
        JSON.stringify(result).length
      : undefined,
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
  clientSignal: AbortSignal | undefined,
  transportConfig: Required<UpstreamTransportConfig>,
): Promise<Response> => {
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
  clientSignal: AbortSignal | undefined,
  onSentPayload: ((payload: ResponsesPayload) => void) | undefined,
  transportConfig: Required<UpstreamTransportConfig>,
  quotaCredential: UpstreamQuotaCredential | undefined,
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
    transportConfig,
  )
  onSentPayload?.(payload)
  if (response.ok) {
    yield* createCopilotHttpEventStream(response)
    return
  }

  if (quotaCredential) await observeHttpQuota(quotaCredential, response)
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
  const upstreamCode =
    (typeof error?.code === "string" && error.code.trim()) || null
  const code =
    (
      response.status === 413
      || (response.status === 400 && isContextOverflow(upstreamCode, message))
    ) ?
      "context_length_exceeded"
    : COPILOT_IMAGE_LIMIT_ERROR.test(message) ? "invalid_prompt"
    : upstreamCode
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
    copilotToken?: string
    requestId: string
    subagentMarker?: SubagentMarker | null
  },
): ResponsesWebSocketRequest => {
  const initiator = getResponsesWebSocketInitiator(preparedHeaders)
  const baseUrl = options.baseUrl ?? copilotBaseUrl(state)
  const headers = copilotWebSocketHeaders(preparedHeaders)
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === "copilot-session-token") delete headers[name]
  }
  const sessionIdentity = JSON.stringify(
    [
      "x-github-api-version",
      "user-agent",
      "editor-version",
      "editor-plugin-version",
      "x-opencode-project",
      "x-opencode-client",
      "x-opencode-session-id",
      "x-opencode-parent-session-id",
      "x-opencode-session",
      "x-session-affinity",
      "x-session-id",
      "x-parent-session-id",
      "x-interaction-id",
      "x-interaction-type",
      "vscode-sessionid",
      "vscode-machineid",
      "editor-device-id",
    ].map((name) => getHeaderValue(headers, name) ?? ""),
  )

  return {
    headers,
    poolKey: buildResponsesWebSocketPoolKey(payload, {
      ...options,
      baseUrl,
      sessionIdentity,
    }),
    payload: buildResponsesWebSocketPayload(payload, initiator),
    url: buildResponsesWebSocketUrl(baseUrl),
  }
}

export const buildResponsesWebSocketPoolKey = (
  payload: ResponsesPayload,
  {
    copilotToken = state.copilotToken,
    requestId,
    subagentMarker,
    baseUrl = copilotBaseUrl(state),
    sessionIdentity = "",
  }: {
    copilotToken?: string
    requestId: string
    subagentMarker?: SubagentMarker | null
    baseUrl?: string
    sessionIdentity?: string
  },
): string => {
  const tokenFingerprint =
    copilotToken ?
      createHash("sha256").update(copilotToken).digest("hex").slice(0, 16)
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
    baseUrl.replace(/\/+$/u, ""),
    sessionIdentity,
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
  options: PooledWebSocketStreamOptions<ResponsesStreamChunk>,
  clientSignal?: AbortSignal,
  continuationSession?: string,
  httpFallback?: () => ResponsesStream,
): ResponsesStream =>
  createResponsesSafeStream(
    streamWithCompactionHttpFallback(
      createContinuableResponsesWebSocketStream(request, options, {
        sessionId: continuationSession,
        clientSignal,
      }),
      clientSignal,
      httpFallback,
    ),
    { signal: clientSignal },
  )

const getResponsesWebSocketOptions = (
  transportConfig: Required<UpstreamTransportConfig>,
): PooledWebSocketStreamOptions<ResponsesStreamChunk> => {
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
  if (event.type !== "error" || !event.error) {
    return normalizeContextOverflow(event)
  }

  consola.warn("Copilot responses websocket stream error:", event.error)
  event.error.code = normalizeCopilotErrorCode(
    event.error.code,
    event.error.message,
  )
  event.code = event.error.code
  event.message = event.error.message
  return true
}

const normalizeContextOverflow = (event: ResponseStreamEvent): boolean => {
  const error =
    event.type === "response.failed" ? event.response?.error
    : event.type === "error" ? (event.error ?? event)
    : null
  if (!error || !isContextOverflow(error.code, error.message)) return false
  error.code = "context_length_exceeded"
  if (event.type === "error") event.code = error.code
  return true
}

const createCopilotHttpEventStream = async function* (
  response: Response,
): ResponsesStream {
  for await (const chunk of createResponsesHttpEventStream(response)) {
    // Keep ordinary SSE chunks intact, including data-only events.
    if (chunk.data?.includes("invalid_request_body")) {
      const event = readResponsesStreamEvent(chunk)
      if (event && normalizeContextOverflow(event)) {
        const normalizedChunk: ResponsesStreamChunk = {
          ...chunk,
          data: JSON.stringify(event),
          [decodedResponsesEvent]: event,
        }
        yield normalizedChunk
        continue
      }
    }
    yield chunk
  }
}
