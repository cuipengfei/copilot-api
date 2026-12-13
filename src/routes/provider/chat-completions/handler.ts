import type { Context } from "hono"

import { streamSSE, type SSEStreamingApi } from "hono/streaming"

import {
  getChatCompletionFailure,
  guardChatCompletionsStream,
} from "~/lib/http/chat-completions-stream"
import {
  type ModelConfig,
  type ResolvedProviderConfig,
  resolveProviderConfigForModel,
} from "@copilot-api/runtime/config"
import {
  applyDashScopePreserveThinkingDefault,
  applyOpenAICompatibleContextCache,
  isDashScopeAliyunProvider,
} from "~/lib/providers/dashscope"
import { HTTPError } from "~/lib/http/error"
import { recordChatCompletionFirstToken } from "~/lib/http/first-token"
import { createHandlerLogger, debugJson } from "~/lib/logger"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import {
  applyForwardableResponseHeaders,
  jsonWithForwardedHeaders,
} from "~/lib/response-headers"
import { setRequestUpstreamQuotaTarget } from "~/lib/providers/upstream-quota-cooldown"
import { writeSSEIfConnected } from "~/lib/http/sse"
import {
  copilotUsageToTokens,
  createProviderTokenUsageRecorder,
  normalizeOpenAIUsage,
  mergeCopilotUsage,
  type CopilotUsageTokens,
  type UsageTokens,
} from "~/lib/token-usage"
import type {
  ChatCompletionChunk,
  ChatCompletionResponse,
  ChatCompletionsPayload,
} from "~/lib/types/chat-completions"
import {
  createProviderProxyResponse,
  forwardProviderChatCompletions,
} from "~/services/providers/provider-proxy"
import { createResponsesHttpEventStream } from "~/services/responses-http"
import {
  applyMissingExtraBody,
  applyModelDefaults,
} from "~/routes/provider/utils"

const logger = createHandlerLogger("provider-chat-completions-handler")

type ProviderUsageRecorder = (
  usage: UsageTokens,
  copilotUsage?: CopilotUsageTokens | null,
) => void

type GuardedChatStreamEvent =
  ReturnType<typeof guardChatCompletionsStream> extends (
    AsyncGenerator<infer T>
  ) ?
    T
  : never

interface ProviderChatUsageState {
  usage: UsageTokens
  copilotUsage?: CopilotUsageTokens | null
}

interface ProviderChatStreamContext extends ProviderChatUsageState {
  provider: string
  recordUsage: ProviderUsageRecorder
  upstreamResponse: Response
  onFailureDrainTimeout?: () => void
  failureDrainTimedOut: boolean
}

const resolveOpenAICompatibleChatProvider = async (
  provider: string,
  model: string,
): Promise<ResolvedProviderConfig | null> => {
  const configuredProvider = await resolveProviderConfig(provider)
  if (!configuredProvider) return null

  const providerConfig = resolveProviderConfigForModel(
    configuredProvider,
    model,
  )
  return providerConfig.type === "openai-compatible" ? providerConfig : null
}

const isProviderStreamingResponse = (
  streamRequested: boolean,
  response: Response,
): boolean =>
  streamRequested
  && (response.headers.get("content-type") ?? "").includes("text/event-stream")

const flushProviderChatUsage = (
  recordUsage: ProviderUsageRecorder,
  usageState: ProviderChatUsageState,
): void => {
  if (usageState.copilotUsage) {
    recordUsage(usageState.usage, usageState.copilotUsage)
    return
  }
  recordUsage(usageState.usage)
}

const respondProviderChatCompletionsJson = async (
  upstreamResponse: Response,
  options: {
    provider: string
    recordUsage: ProviderUsageRecorder
  },
): Promise<Response> => {
  const responseBody = (await upstreamResponse
    .clone()
    .json()) as ChatCompletionResponse
  flushProviderChatUsage(options.recordUsage, {
    usage: normalizeOpenAIUsage(responseBody.usage),
    copilotUsage: responseBody.copilot_usage,
  })
  const failure = getChatCompletionFailure(responseBody)
  if (failure) {
    logger.error("Provider chat completion failed", {
      provider: options.provider,
      type: failure.type,
      code: failure.code,
      message: failure.message,
    })
    return jsonWithForwardedHeaders(
      { error: failure },
      upstreamResponse.headers,
      {
        status: 502,
      },
    )
  }

  debugJson(logger, "provider.chat_completions.response", responseBody)
  return createProviderProxyResponse(upstreamResponse)
}

export async function handleProviderChatCompletionsForProvider(
  c: Context,
  options: {
    payload: ChatCompletionsPayload
    provider: string
  },
): Promise<Response> {
  const { payload, provider } = options
  setRequestUpstreamQuotaTarget(payload.model)
  const providerConfig = await resolveOpenAICompatibleChatProvider(
    provider,
    payload.model,
  )
  if (!providerConfig) {
    return c.json(
      {
        error: {
          message: `Provider '${provider}' does not support the /v1/chat/completions endpoint`,
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  const modelConfig = providerConfig.models?.[payload.model]
  applyModelDefaults(payload, modelConfig)
  applyMissingExtraBody(payload, {
    extraBody: modelConfig?.extraBody,
  })
  applyProviderStreamOptions(payload)
  applyDashScopePreserveThinkingDefault(payload, providerConfig)
  applyProviderContextCache(payload, modelConfig, providerConfig)

  const drainAbort = new AbortController()
  const upstreamSignal = AbortSignal.any([c.req.raw.signal, drainAbort.signal])

  const upstreamResponse = await forwardProviderChatCompletions(
    providerConfig,
    payload,
    c.req.raw.headers,
    { clientSignal: upstreamSignal },
  )

  if (!upstreamResponse.ok) {
    logger.error("Failed to create provider chat completions", {
      provider,
      statusCode: upstreamResponse.status,
    })
    throw new HTTPError(
      `Failed to create ${provider} chat completions`,
      upstreamResponse,
    )
  }

  const recordUsage = createProviderChatCompletionsUsageRecorder(
    payload,
    provider,
    modelConfig,
    providerConfig,
  )

  if (isProviderStreamingResponse(Boolean(payload.stream), upstreamResponse)) {
    return streamProviderChatCompletions(c, {
      onFailureDrainTimeout: () => {
        drainAbort.abort(
          new Error("Failed stream usage drain deadline exceeded"),
        )
      },
      provider,
      recordUsage,
      upstreamResponse,
    })
  }

  return respondProviderChatCompletionsJson(upstreamResponse, {
    provider,
    recordUsage,
  })
}

const applyProviderStreamOptions = (payload: ChatCompletionsPayload): void => {
  if (!payload.stream) {
    return
  }

  payload.stream_options = {
    ...(payload.stream_options ?? {}),
    include_usage: true,
  }
}

const applyProviderContextCache = (
  payload: ChatCompletionsPayload,
  modelConfig: ModelConfig | undefined,
  providerConfig: ResolvedProviderConfig,
): void => {
  const isDashScopeProvider = isDashScopeAliyunProvider(providerConfig)
  const contextCacheEnabled = modelConfig?.contextCache ?? isDashScopeProvider
  if (contextCacheEnabled) {
    applyOpenAICompatibleContextCache(payload)
  }
}

const createProviderChatCompletionsUsageRecorder = (
  payload: ChatCompletionsPayload,
  provider: string,
  modelConfig: ModelConfig | undefined,
  providerConfig: Pick<
    ResolvedProviderConfig,
    "baseUrl" | "modelsDevProviderId" | "pricingCurrency"
  >,
) =>
  createProviderTokenUsageRecorder({
    baseUrl: providerConfig.baseUrl,
    endpoint: "chat_completions",
    model: payload.model,
    modelsDevProviderId: providerConfig.modelsDevProviderId,
    pricing: modelConfig?.pricing,
    pricingCurrency: providerConfig.pricingCurrency,
    providerName: provider,
  })

const accumulateProviderChatUsage = (
  context: ProviderChatStreamContext,
  parsedChunk: ChatCompletionChunk | null,
): void => {
  if (!parsedChunk) return

  if (parsedChunk.usage) {
    context.usage = normalizeOpenAIUsage(parsedChunk.usage)
  }
  if (parsedChunk.copilot_usage) {
    context.copilotUsage = mergeCopilotUsage(
      context.copilotUsage ?? {},
      copilotUsageToTokens(parsedChunk.copilot_usage),
    )
  }
}

const observeProviderChatStreamEvent = (
  context: ProviderChatStreamContext,
  guarded: GuardedChatStreamEvent,
): void => {
  if (guarded.failure) {
    logger.error("Provider chat completion failed", {
      provider: context.provider,
      type: guarded.failure.type,
      code: guarded.failure.code,
      message: guarded.failure.message,
      failureDrainTimedOut: context.failureDrainTimedOut,
    })
  } else {
    debugJson(logger, "provider.chat_completions.stream_chunk", guarded.message)
  }
  recordChatCompletionFirstToken(guarded.completion)
  accumulateProviderChatUsage(context, guarded.completion)
}

const finalizeProviderChatStream = async (
  stream: SSEStreamingApi,
  context: ProviderChatStreamContext,
): Promise<void> => {
  try {
    flushProviderChatUsage(context.recordUsage, context)
  } finally {
    if (!stream.closed) {
      await stream.close()
    }
  }
}

const pumpProviderChatCompletionsStream = async (
  stream: SSEStreamingApi,
  context: ProviderChatStreamContext,
): Promise<void> => {
  try {
    for await (const guarded of guardChatCompletionsStream(
      createResponsesHttpEventStream(context.upstreamResponse),
      {
        onFailureDrainTimeout: () => {
          context.failureDrainTimedOut = true
          context.onFailureDrainTimeout?.()
        },
      },
    )) {
      observeProviderChatStreamEvent(context, guarded)
      await writeSSEIfConnected(stream, {
        event: guarded.message.event,
        data: guarded.message.data ?? "",
      })
    }
  } finally {
    await finalizeProviderChatStream(stream, context)
  }
}

const streamProviderChatCompletions = (
  c: Context,
  {
    onFailureDrainTimeout,
    provider,
    recordUsage,
    upstreamResponse,
  }: {
    onFailureDrainTimeout?: () => void
    provider: string
    recordUsage: ProviderUsageRecorder
    upstreamResponse: Response
  },
): Response => {
  logger.debug("provider.chat_completions.streaming", {
    provider,
  })
  applyForwardableResponseHeaders(c, upstreamResponse.headers)
  const context: ProviderChatStreamContext = {
    failureDrainTimedOut: false,
    onFailureDrainTimeout,
    provider,
    recordUsage,
    upstreamResponse,
    usage: {},
  }
  return streamSSE(c, (stream) =>
    pumpProviderChatCompletionsStream(stream, context),
  )
}
