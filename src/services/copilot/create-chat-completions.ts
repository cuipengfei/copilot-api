import consola from "consola"
import { randomUUID } from "node:crypto"

import { getChatCompletionFailure } from "~/lib/http/chat-completions-stream"
import { COMPACT_REQUEST, type CompactType } from "~/lib/http/compact"
import type { SubagentMarker } from "~/lib/http/subagent"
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
} from "~/lib/providers/api-config"
import {
  getReasoningEffortForModel,
  getUpstreamTransportConfig,
} from "~/lib/config"
import { logCopilotRateLimits } from "~/lib/providers/copilot-rate-limit"
import { HTTPError } from "~/lib/http/error"
import { attachPremiumInfo, getPremiumInfoFromHeaders } from "~/lib/logger"
import { resolveSupportedReasoningEffort } from "~/lib/catalog/reasoning-effort"
import { setPluginRequestActualModel } from "~/lib/http/request-context"
import { attachResponseHeaders } from "~/lib/response-headers"
import { resolveInitiatorWithSmartAgent } from "~/lib/smart-agent"
import { state } from "~/lib/state"
import {
  createMockRequestContext,
  extractUpstreamTelemetryHeaders,
} from "~/services/telemetry/mock-values"
import {
  captureStreamResponseModel,
  trackRequestSent,
  trackResponseError,
} from "~/services/telemetry/telemetry"

import { attachAutoSessionToken } from "~/services/copilot/auto-session-retry"
import { ensureChatCompletionOkResponse } from "~/services/copilot/chat-completions-compat"
import {
  applyCopilotContextCache,
  isCopilotGeminiModel,
} from "~/services/copilot/context-cache"
import { sendCopilotRequest } from "~/services/copilot/request"
import {
  emitCopilotResponseSuccessTelemetry,
  type CopilotResponseSuccessTelemetry,
} from "~/services/copilot/response-success-telemetry"
import { createResponsesHttpEventStream } from "~/services/responses-http"

export type { CopilotUsage } from "~/lib/token-usage"

// 显式请求优先；配置默认值按模型声明的能力转换。
export const resolveChatCompletionsReasoningEffort = (
  payload: Pick<ChatCompletionsPayload, "model" | "reasoning_effort">,
): string | undefined => {
  if (payload.reasoning_effort !== undefined) return payload.reasoning_effort

  const supportedEfforts = state.models?.data.find(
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
  clientSignal?: AbortSignal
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
): Promise<Record<string, string>> => {
  const enableVision = hasChatImageContent(payload)
  // Agent/user check: only the last message determines initiator
  const lastMessage = payload.messages.at(-1)
  const isAgentCall =
    lastMessage !== undefined
    && ["assistant", "tool"].includes(lastMessage.role)
  const { initiator } = await resolveInitiatorWithSmartAgent(
    isAgentCall ? "agent" : "user",
  )

  const headers: Record<string, string> = {
    ...copilotHeaders(state, options?.requestId, enableVision),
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
  await attachAutoSessionToken(headers, payload.model, "/chat/completions")
  return headers
}

const prepareChatUpstreamPayload = (
  payload: ChatCompletionsPayload,
): ChatCompletionsPayload => {
  const reasoningEffort = resolveChatCompletionsReasoningEffort(payload)
  const upstreamPayload =
    reasoningEffort === payload.reasoning_effort ?
      payload
    : { ...payload, reasoning_effort: reasoningEffort }
  if (isCopilotGeminiModel(payload.model)) {
    applyCopilotContextCache(upstreamPayload, "gemini")
  }
  return upstreamPayload
}

const sendChatCompletionRequest = async ({
  url,
  headers,
  payload,
  clientSignal,
  telemetry,
}: SendChatRequestOptions): Promise<Response> => {
  let response: Response
  try {
    response = await sendCopilotRequest(url, {
      headers,
      payload,
      clientSignal,
      transportConfig: getUpstreamTransportConfig(),
    })
  } catch (error) {
    if (error instanceof HTTPError) {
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

  return await ensureChatCompletionOkResponse({
    url,
    response,
    payload,
    headers,
    start: telemetry.start,
    requestId: telemetry.requestId,
    modelCallId: telemetry.modelCallId,
    telemetryContext: telemetry.telemetryContext,
    clientSignal,
  })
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
    bytesReceived: JSON.stringify(result).length,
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
  if (!state.copilotToken) throw new Error("Copilot token not found")
  const clientSignal = options?.clientSignal
  clientSignal?.throwIfAborted()

  const upstreamPayload = prepareChatUpstreamPayload(payload)
  if (options?.applyResponsesBodyLimit) {
    // Leave room for the client's compaction request without changing its history.
    const limitMiB = options.compactType === COMPACT_REQUEST ? 5 : 4
    if (Buffer.byteLength(JSON.stringify(upstreamPayload)) > limitMiB * MIB) {
      throw new CopilotChatCompletionsContextLengthError(
        `The GitHub Copilot Chat Completions request exceeds ${limitMiB} MiB. Compact the conversation or start a new one with fewer images.`,
      )
    }
  }

  const modelCallId = randomUUID()
  const headers = await buildChatCompletionHeaders(payload, options)
  // Extract requestId from already-built headers (do NOT re-generate)
  const requestId = headers["x-request-id"]
  const start = Date.now()
  const telemetryContext = createMockRequestContext({
    requestId,
    model: payload.model,
    sessionId: options?.sessionId,
  })
  trackRequestSent({ context: telemetryContext, modelCallId })

  consola.debug(`<-- model: ${payload.model}`)
  const url = `${copilotBaseUrl(state)}/chat/completions`
  setPluginRequestActualModel(payload.model)

  const telemetry: ChatTelemetryMeta = {
    model: payload.model,
    start,
    requestId,
    modelCallId,
    telemetryContext,
  }
  const okResponse = await sendChatCompletionRequest({
    url,
    headers,
    payload: upstreamPayload,
    clientSignal,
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
