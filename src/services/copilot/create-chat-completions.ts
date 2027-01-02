import consola from "consola"
import { randomUUID } from "node:crypto"

import { getChatCompletionFailure } from "~/lib/http/chat-completions-stream"
import {
  COMPACT_REQUEST,
  type CompactType,
} from "@copilot-api/runtime/http/compact"
import type { SubagentMarker } from "@copilot-api/runtime/http/subagent"
import { requestContext } from "@copilot-api/runtime/http/request-context-store"
import type {
  ChatCompletionErrorResponse,
  ChatCompletionResponse,
  ChatCompletionsPayload,
} from "~/lib/types/chat-completions"
import type { TelemetryRequestContext } from "~/services/telemetry/types"

import {
  copilotBaseUrl,
  copilotHeaders,
  prepareForCompact,
  prepareInteractionHeaders,
} from "@copilot-api/runtime/providers/api-config"
import {
  getConfig,
  getReasoningEffortForModel,
  getUpstreamTransportConfig,
} from "@copilot-api/runtime/config"
import { logCopilotRateLimits } from "@copilot-api/runtime/providers/copilot-rate-limit"
import { HTTPError } from "~/lib/http/error"
import { attachPremiumInfo, getPremiumInfoFromHeaders } from "~/lib/logger"
import { resolveSupportedReasoningEffort } from "~/lib/catalog/reasoning-effort"
import {
  getApiKeyModelAccessError,
  prepareUpstreamAttempt,
} from "~/lib/http/request-context"
import { attachResponseHeaders } from "~/lib/response-headers"
import { state, type State } from "@copilot-api/runtime/state"
import {
  createMockRequestContext,
  extractUpstreamTelemetryHeaders,
} from "~/services/telemetry/mock-values"
import {
  captureStreamResponseModel,
  isTelemetrySampled,
  trackRequestSent,
  trackResponseError,
} from "~/services/telemetry/telemetry"

import { attachAutoSessionToken } from "~/services/copilot/auto-session-retry"
import {
  discardRejectedCopilotChatAttachments,
  getEvictableCopilotChatAttachments,
  hasChangedCopilotAttachments,
  prepareCopilotChatAttachments,
} from "~/services/copilot/chat-attachments"
import {
  observeCopilotHttpQuota,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"
import { ensureChatCompletionOkResponse } from "~/services/copilot/chat-completions-compat"
import {
  applyCopilotContextCache,
  isCopilotGeminiModel,
} from "~/services/copilot/context-cache"
import {
  sendCopilotRequest,
  type CopilotHttpRequestOptions,
} from "~/services/copilot/request"
import {
  emitCopilotResponseSuccessTelemetry,
  type CopilotResponseSuccessTelemetry,
} from "~/services/copilot/response-success-telemetry"
import { createResponsesHttpEventStream } from "~/services/responses-http"

export type { CopilotUsage } from "~/lib/token-usage"

// 显式请求优先；配置默认值按模型声明的能力转换。
export const resolveChatCompletionsReasoningEffort = (
  payload: Pick<ChatCompletionsPayload, "model" | "reasoning_effort">,
  runtime: State = state,
): string | undefined => {
  if (payload.reasoning_effort !== undefined) return payload.reasoning_effort

  const supportedEfforts = runtime.models?.data.find(
    (model) => model.id === payload.model,
  )?.capabilities?.supports?.reasoning_effort
  if (supportedEfforts?.length === 0) return undefined

  return resolveSupportedReasoningEffort(
    getReasoningEffortForModel(payload.model),
    supportedEfforts,
  )
}

interface CreateChatCompletionsOptions {
  clientSignal?: AbortSignal
  subagentMarker?: SubagentMarker | null
  requestId?: string
  sessionId?: string
  compactType?: CompactType
  applyResponsesBodyLimit?: boolean
}

interface ChatTelemetryMeta {
  model: string
  start: number
  requestId: string | undefined
  modelCallId: string
  telemetryContext: TelemetryRequestContext
}

interface SendChatRequestOptions {
  url: string
  headers: Record<string, string>
  payload: ChatCompletionsPayload
  body: string
  getRetryPayload?: () => ChatCompletionsPayload
  clientSignal?: AbortSignal
  transportConfig: CopilotHttpRequestOptions["transportConfig"]
  retryAttachments?: (response: Response) => Promise<string | undefined>
  telemetry: ChatTelemetryMeta
}

const hasChatImageContent = (payload: ChatCompletionsPayload): boolean =>
  payload.messages.some(
    (msg) =>
      typeof msg.content !== "string"
      && msg.content?.some((part) => part.type === "image_url"),
  )

const buildChatCompletionHeaders = async (
  payload: ChatCompletionsPayload,
  options?: CreateChatCompletionsOptions,
  runtime: State = state,
): Promise<Record<string, string>> => {
  const enableVision = hasChatImageContent(payload)
  // Agent/user check: only the last message determines initiator
  const lastMessage = payload.messages.at(-1)
  const isAgentCall =
    lastMessage !== undefined
    && ["assistant", "tool"].includes(lastMessage.role)
  const initiator = isAgentCall ? "agent" : "user"

  const headers: Record<string, string> = {
    ...copilotHeaders(runtime, options?.requestId, enableVision),
    "x-initiator": initiator,
  }
  if (options?.sessionId || options?.subagentMarker) {
    prepareInteractionHeaders(
      options.sessionId,
      Boolean(options.subagentMarker),
      headers,
    )
  }
  prepareForCompact(headers, options?.compactType)
  await attachAutoSessionToken(
    headers,
    payload.model,
    "/chat/completions",
    runtime,
  )
  return headers
}

const prepareChatUpstreamPayload = (
  payload: ChatCompletionsPayload,
  runtime: State = state,
): ChatCompletionsPayload => {
  const reasoningEffort = resolveChatCompletionsReasoningEffort(
    payload,
    runtime,
  )
  const upstreamPayload =
    reasoningEffort === payload.reasoning_effort ?
      payload
    : { ...payload, reasoning_effort: reasoningEffort }
  if (isCopilotGeminiModel(payload.model, runtime)) {
    applyCopilotContextCache(upstreamPayload, "gemini")
  }
  return upstreamPayload
}

const sendChatCompletionRequest = async ({
  url,
  headers,
  payload,
  body: originalBody,
  getRetryPayload,
  clientSignal,
  transportConfig,
  retryAttachments,
  telemetry,
}: SendChatRequestOptions): Promise<Response> => {
  let currentBody = originalBody
  const send = (requestBody: string) =>
    sendCopilotRequest(url, {
      headers,
      payload,
      body: requestBody,
      clientSignal,
      transportConfig,
    })
  let response: Response
  try {
    let initialError: HTTPError | undefined
    try {
      response = await send(currentBody)
    } catch (error) {
      if (!(error instanceof HTTPError)) throw error
      initialError = error
      response = error.response
    }
    const retryBody = await retryAttachments?.(response)
    if (retryBody) {
      await response.body?.cancel().catch(() => {})
      currentBody = retryBody
      response = await send(currentBody)
    } else if (initialError) {
      throw initialError
    }
  } catch (error) {
    if (error instanceof HTTPError) {
      await observeCopilotHttpQuota(error.response, payload.model)
      logCopilotRateLimits(error.response.headers)
      consola.error("Failed to create chat completions", error.response.status)
      trackResponseError({
        model: telemetry.model,
        durationMs: Date.now() - telemetry.start,
        statusCode: error.response.status,
        apiType: "chatCompletions",
        requestId: telemetry.requestId,
        ...extractUpstreamTelemetryHeaders(error.response.headers),
        modelCallId: telemetry.modelCallId,
        sampled: telemetry.telemetryContext.sampled,
        conversationId: telemetry.telemetryContext.conversationId,
      })
    }
    throw error
  }
  logCopilotRateLimits(response.headers)

  try {
    return await ensureChatCompletionOkResponse({
      url,
      response,
      payload,
      getRetryPayload:
        currentBody !== originalBody ?
          () => JSON.parse(currentBody) as ChatCompletionsPayload
        : getRetryPayload,
      headers,
      start: telemetry.start,
      requestId: telemetry.requestId,
      modelCallId: telemetry.modelCallId,
      telemetryContext: telemetry.telemetryContext,
      clientSignal,
    })
  } catch (error) {
    if (error instanceof HTTPError) {
      await observeCopilotHttpQuota(error.response, payload.model)
    }
    throw error
  }
}

const createChatCompletionStream = async function* (
  okResponse: Response,
  telemetry: CopilotResponseSuccessTelemetry,
) {
  try {
    for await (const chunk of createResponsesHttpEventStream(okResponse)) {
      captureStreamResponseModel({
        context: telemetry.telemetryContext,
        chunk,
        apiType: "chatCompletions",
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

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const finalizeNonStreamingChatCompletion = async (
  okResponse: Response,
  telemetry: CopilotResponseSuccessTelemetry,
) => {
  const result = (await okResponse.json()) as
    ChatCompletionResponse | ChatCompletionErrorResponse
  const raw: unknown = result
  // 部分 Copilot 模型在非流式响应中省略 object，仅对确认为成功的标准载荷原地补齐。
  if (
    isPlainRecord(raw)
    && raw.object === undefined
    && !getChatCompletionFailure(raw)
    && (!raw.copilot_errors
      || (Array.isArray(raw.copilot_errors) && raw.copilot_errors.length === 0))
    && Array.isArray(raw.choices)
    && raw.choices.every(
      (choice) => isPlainRecord(choice) && isPlainRecord(choice.message),
    )
  ) {
    raw.object = "chat.completion"
  }
  const finishReason =
    result.choices?.length ? result.choices[0].finish_reason : "stop"
  emitCopilotResponseSuccessTelemetry(telemetry, {
    finishReason,
    modelInvoked: result.model,
    promptTokens: result.usage?.prompt_tokens,
    completionTokens: result.usage?.completion_tokens,
    bytesReceived:
      isTelemetrySampled(telemetry.telemetryContext) ?
        JSON.stringify(result).length
      : undefined,
  })
  return attachResponseHeaders(
    attachPremiumInfo(result, getPremiumInfoFromHeaders(okResponse.headers)),
    okResponse.headers,
  )
}

const MIB = 1024 * 1024

export class CopilotChatCompletionsContextLengthError extends Error {}

export const createChatCompletions = async (
  payload: ChatCompletionsPayload,
  options?: CreateChatCompletionsOptions,
) => {
  const clientSignal = options?.clientSignal
  // Attachment uploads can run while another account is being selected.
  const runtime = { ...(await resolveCopilotRequestRuntime(clientSignal)) }
  if (!runtime.copilotToken) throw new Error("Copilot token not found")
  clientSignal?.throwIfAborted()
  const accessError = getApiKeyModelAccessError(
    requestContext.getStore()?.apiKey,
    payload.model,
    undefined,
    "chat_completions",
  )
  if (accessError) throw accessError

  const upstreamPayload = prepareChatUpstreamPayload(payload, runtime)
  const enableVision = hasChatImageContent(upstreamPayload)
  const baseUrl = copilotBaseUrl(runtime)
  const transportConfig = getUpstreamTransportConfig()
  const limitMiB = options?.compactType === COMPACT_REQUEST ? 5 : 4
  const bodyLimitBytes = limitMiB * MIB
  let originalBody: string | undefined
  const getOriginalBody = () =>
    (originalBody ??= JSON.stringify(upstreamPayload))
  const prepareAttachments = () =>
    prepareCopilotChatAttachments(upstreamPayload, {
      baseUrl,
      runtime,
      timeoutMs: transportConfig.headersTimeoutMs,
      clientSignal,
    })
  const prepared =
    enableVision && getConfig().useCopilotChatImageUploads === true ?
      await prepareAttachments()
    : undefined
  const body = prepared?.body ?? getOriginalBody()
  if (
    options?.applyResponsesBodyLimit
    && Buffer.byteLength(body) > bodyLimitBytes
  ) {
    throw new CopilotChatCompletionsContextLengthError(
      `The GitHub Copilot Chat Completions request exceeds ${limitMiB} MiB. Compact the conversation or start a new one with fewer images.`,
    )
  }
  const modelCallId = randomUUID()
  const headers = await buildChatCompletionHeaders(
    upstreamPayload,
    options,
    runtime,
  )
  // Extract requestId from already-built headers (do NOT re-generate)
  const requestId = headers["x-request-id"]
  const start = Date.now()
  const telemetryContext = createMockRequestContext({
    requestId,
    model: payload.model,
    sessionId: options?.sessionId,
    runtime,
  })
  trackRequestSent({ context: telemetryContext, modelCallId })

  consola.debug(`<-- model: ${payload.model}`)
  const url = `${baseUrl}/chat/completions`

  const telemetry: ChatTelemetryMeta = {
    model: payload.model,
    start,
    requestId,
    modelCallId,
    telemetryContext,
  }
  prepareUpstreamAttempt(payload.model, undefined, "chat_completions")
  const okResponse = await sendChatCompletionRequest({
    url,
    headers,
    payload: upstreamPayload,
    body,
    getRetryPayload:
      prepared ? () => JSON.parse(body) as ChatCompletionsPayload : undefined,
    clientSignal,
    transportConfig,
    retryAttachments:
      prepared ?
        async (response) => {
          const evictableAttachments =
            getEvictableCopilotChatAttachments(prepared)
          if (
            !evictableAttachments
            || !(await discardRejectedCopilotChatAttachments(
              response,
              evictableAttachments,
            ))
          ) {
            return undefined
          }
          const retried = await prepareAttachments()
          const retryBody = retried?.body ?? getOriginalBody()
          if (
            !hasChangedCopilotAttachments(evictableAttachments, retried)
            || retryBody === body
            || (options?.applyResponsesBodyLimit
              && Buffer.byteLength(retryBody) > bodyLimitBytes)
          ) {
            return undefined
          }
          return retryBody
        }
      : undefined,
    telemetry,
  })

  const timeSinceIssuedMs = Date.now() - start
  Object.assign(
    telemetryContext,
    extractUpstreamTelemetryHeaders(okResponse.headers),
  )
  const successTelemetry: CopilotResponseSuccessTelemetry = {
    apiType: "chatCompletions",
    model: payload.model,
    start,
    timeSinceIssuedMs,
    modelCallId,
    telemetryContext,
  }
  if (payload.stream) {
    return attachResponseHeaders(
      attachPremiumInfo(
        createChatCompletionStream(okResponse, successTelemetry),
        getPremiumInfoFromHeaders(okResponse.headers),
      ),
      okResponse.headers,
    )
  }

  return await finalizeNonStreamingChatCompletion(okResponse, successTelemetry)
}
