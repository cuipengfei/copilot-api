import consola from "consola"

import { resolveEffortForLog } from "@copilot-api/runtime/config"
import { HTTPError } from "~/lib/http/error"
import {
  colorizeModel,
  createHandlerLogger,
  getAttachedPremiumInfo,
  shouldUseColor,
  writeStreamLog,
} from "~/lib/logger"
import { resolveSupportedReasoningEffort } from "~/lib/catalog/reasoning-effort"
import type {
  Reasoning,
  ResponsesPayload,
  ResponsesTransport,
} from "~/lib/types/responses"
import { isCodexUserAgent } from "~/lib/cli/user-agent"

import { sanitizeAllInputImages } from "~/services/execution/responses/utils"
export {
  applyForwardableResponseHeaders,
  getAttachedResponseHeaders,
  jsonWithForwardedHeaders,
} from "~/lib/response-headers"

const logger = createHandlerLogger("responses-handler")

export const shouldUseChatFallback = ({
  userAgent,
  selectedModel,
  responsesTransport,
}: {
  userAgent: string | undefined
  selectedModel: { supported_endpoints?: Array<string> } | undefined
  responsesTransport: ResponsesTransport | null
}): boolean => {
  if (isCodexUserAgent(userAgent) || responsesTransport) return false

  const supportedEndpoints = selectedModel?.supported_endpoints ?? []
  return (
    !supportedEndpoints.includes("/v1/messages")
    && (supportedEndpoints.includes("/chat/completions")
      || supportedEndpoints.includes("/v1/chat/completions"))
  )
}

export const prepareNativeResponsesRequest = ({
  payload,
  supportedEfforts,
}: {
  payload: ResponsesPayload
  supportedEfforts: Array<string> | undefined
}): void => {
  const effortForLog = resolveEffortForLog(
    payload.reasoning?.effort ?? undefined,
    payload.model,
  )
  let sentEffort: string | undefined = effortForLog.value
  if (effortForLog.source === "config") {
    // 空能力列表表示模型不接受 effort；未知能力列表沿用配置默认值。
    sentEffort =
      supportedEfforts === undefined ? effortForLog.value
      : supportedEfforts.length === 0 ? undefined
      : resolveSupportedReasoningEffort(effortForLog.value, supportedEfforts)
    if (sentEffort) {
      payload.reasoning = {
        ...payload.reasoning,
        effort: sentEffort as NonNullable<Reasoning>["effort"],
      }
    }
  }
  const model = shouldUseColor() ? colorizeModel(payload.model) : payload.model
  consola.info(
    `IN ${model} [effort=${sentEffort ?? "unsupported"} (${effortForLog.source})]`,
  )
}

export const retryResponsesWithoutImages = async <T>({
  error,
  payload,
  retry,
}: {
  error: unknown
  payload: ResponsesPayload
  retry: () => Promise<T>
}): Promise<T> => {
  if (!(error instanceof HTTPError) || error.response.status !== 413) {
    throw error
  }

  const count = sanitizeAllInputImages(payload)
  if (count === 0) throw error

  logger.warn(
    `Omitted ${count} input image(s) after Copilot Responses rejected the payload as too large`,
  )
  return await retry()
}

export const logResponsesCompletion = ({
  model,
  response,
  chunks,
}: {
  model: string
  response: unknown
  chunks: number
}): void => {
  const premium = getAttachedPremiumInfo(response)
  writeStreamLog({ model, chunks, done: true, premium }, true)
}
