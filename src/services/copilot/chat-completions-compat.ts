import consola from "consola"

import type { ChatCompletionsPayload } from "~/lib/types/chat-completions"
import type { TelemetryRequestContext } from "~/services/telemetry/types"

import { getUpstreamTransportConfig } from "@copilot-api/runtime/config"
import { HTTPError } from "~/lib/http/error"
import {
  createHttpErrorWithCause,
  isThinkingBlockError,
  readErrorBodyJson,
} from "~/services/copilot/error-body"
import { sendCopilotHttpRequest } from "~/services/copilot/request"
import { extractUpstreamTelemetryHeaders } from "~/services/telemetry/mock-values"
import { trackResponseError } from "~/services/telemetry/telemetry"

/** 错误重试策略入参：首个响应由入口传入，其余为请求上下文。 */
export interface EnsureChatCompletionOkResponseOptions {
  url: string
  response: Response
  payload: ChatCompletionsPayload
  getRetryPayload?: () => ChatCompletionsPayload
  headers: Record<string, string>
  start: number
  requestId?: string
  modelCallId: string
  telemetryContext: TelemetryRequestContext
  clientSignal?: AbortSignal
}

/** 剥离 assistant 消息的 reasoning 字段，避免签名校验失败。 */
export const stripReasoningFields = (
  payload: ChatCompletionsPayload,
): ChatCompletionsPayload => ({
  ...payload,
  messages: payload.messages.map((msg) => {
    if (msg.role !== "assistant") return msg

    const { reasoning_opaque: _sig, reasoning_text: _text, ...rest } = msg
    return rest
  }),
})

/**
 * 本地错误策略：ok 直通；400 且命中 thinking block 错误时剥离 reasoning
 * 字段后重发一次（TLS-only 重试，headers/signal/timeouts 不变，payload 在
 * 发送时重新序列化，成功则返回重试响应交给入口的正常成功流程）；其余
 * 失败按上游原文记录并抛 HTTPError。
 */
export const ensureChatCompletionOkResponse = async ({
  url,
  response,
  payload,
  getRetryPayload,
  headers,
  start,
  requestId,
  modelCallId,
  telemetryContext,
  clientSignal,
}: EnsureChatCompletionOkResponseOptions): Promise<Response> => {
  if (response.ok) return response

  const recordChatError = (errorResponse: Response) => {
    trackResponseError({
      model: payload.model,
      durationMs: Date.now() - start,
      statusCode: errorResponse.status,
      apiType: "chatCompletions",
      requestId,
      ...extractUpstreamTelemetryHeaders(errorResponse.headers),
      modelCallId,
      sampled: telemetryContext.sampled,
      conversationId: telemetryContext.conversationId,
    })
  }

  if (response.status === 400) {
    let errorBody: unknown
    try {
      errorBody = await readErrorBodyJson(response)
    } catch (readError) {
      consola.error("Failed to create chat completions", response.status)
      recordChatError(response)
      throw createHttpErrorWithCause({
        message: "Failed to create chat completions",
        response,
        cause: readError,
      })
    }

    if (isThinkingBlockError(errorBody)) {
      consola.warn(
        "Thinking block error detected, retrying with reasoning fields stripped",
      )
      const retryResponse = await sendCopilotHttpRequest(url, {
        headers,
        payload: stripReasoningFields(
          getRetryPayload ? getRetryPayload() : payload,
        ),
        clientSignal,
        transportConfig: getUpstreamTransportConfig(),
      })
      if (!retryResponse.ok) {
        consola.error("Retry also failed", retryResponse.status)
        recordChatError(retryResponse)
        throw new HTTPError(
          "Failed to create chat completions (after retry)",
          retryResponse,
        )
      }
      return retryResponse
    }
  }

  consola.error("Failed to create chat completions", response.status)
  recordChatError(response)
  throw new HTTPError("Failed to create chat completions", response)
}
