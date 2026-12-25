import type { Context } from "hono"

import type { SSEStreamingApi } from "hono/streaming"

import type {
  AnthropicMessageDeltaEvent,
  AnthropicMessagesPayload,
  AnthropicStreamEventData,
  AnthropicStreamState,
} from "~/lib/types/anthropic"
import type {
  ChatCompletionChunk,
  ChatCompletionErrorResponse,
  ChatCompletionResponse,
  ChatCompletionsPayload,
  Message,
} from "~/lib/types/chat-completions"

import {
  getChatCompletionFailure,
  guardChatCompletionsStream,
  type ChatCompletionFailure,
} from "~/lib/http/chat-completions-stream"
import {
  type ModelConfig,
  type ResolvedProviderConfig,
} from "@copilot-api/runtime/config"
import { getProviderModelConfig } from "@copilot-api/runtime/catalog/provider-model-catalog"
import {
  applyDashScopePreserveThinkingDefault,
  applyOpenAICompatibleContextCache,
  isDashScopeAliyunProvider,
} from "~/lib/providers/dashscope"
import { HTTPError } from "~/lib/http/error"
import { recordChatCompletionFirstToken } from "~/lib/http/first-token"
import { streamGeneratedMessages } from "~/lib/http/messages-safeguards"
import { debugJson, debugLazy } from "~/lib/logger"
import { getProviderModelPdfSupport } from "~/lib/catalog/model-pdf-support"
import {
  applyForwardableResponseHeaders,
  jsonWithForwardedHeaders,
} from "~/lib/response-headers"
import { writeSSEIfConnected } from "~/lib/http/sse"
import {
  copilotUsageToTokens,
  mergeAnthropicUsage,
  mergeCopilotUsage,
  normalizeOpenAIUsage,
  type CopilotUsageTokens,
  type TokenUsageEndpoint,
  type UsageTokens,
} from "~/lib/token-usage"
import { translateToOpenAI } from "~/services/routing/translate-request"
import { translateToAnthropic } from "~/protocols/messages-chat/translation"
import {
  flushPendingAnthropicStreamEvents,
  translateChunkToAnthropicEvents,
  translateErrorToAnthropicErrorEvent,
} from "~/protocols/messages-chat/stream"

import { forwardProviderChatCompletions } from "~/services/providers/provider-proxy"
import { createResponsesHttpEventStream } from "~/services/responses-http"
import { applyMissingExtraBody } from "~/routes/provider/utils"
import {
  dropUnsupportedThinkingBudget,
  logReasoningTextOpaqueDrops,
} from "../local-behavior"

import { logger } from "./log"
import { createProviderMessagesUsageRecorder } from "./usage"

export const getRequestThinkingBudget = (
  payload: AnthropicMessagesPayload,
): number | undefined => {
  const budget = payload.thinking?.budget_tokens
  if (typeof budget !== "number" || !Number.isFinite(budget)) {
    return undefined
  }
  return budget
}

export const applyOpenAICompatibleThinkingBudget = (
  payload: ChatCompletionsPayload,
  source: AnthropicMessagesPayload,
): void => {
  const thinkingBudget = getRequestThinkingBudget(source)
  if (thinkingBudget !== undefined) {
    payload.thinking_budget = thinkingBudget
    return
  }

  if (payload.thinking_budget === undefined) {
    delete payload.thinking_budget
  }
}

export const applyOpenAICompatibleExtraBodyThinkingBudget = (
  payload: ChatCompletionsPayload,
  options: { extraBody: Record<string, unknown> | undefined },
): void => {
  const { extraBody } = options
  if (!extraBody || !Object.hasOwn(extraBody, "thinking_budget")) {
    return
  }

  const rawPayload = payload as Record<string, unknown>
  rawPayload.thinking_budget = extraBody.thinking_budget
}

export const handleOpenAICompatibleProviderMessages = async (
  c: Context,
  options: {
    forwardStructuredOutput?: boolean
    modelConfig: ModelConfig | undefined
    omitTrailingThinkingSignature?: boolean
    payload: AnthropicMessagesPayload
    provider: string
    providerConfig: ResolvedProviderConfig
    usageEndpoint?: TokenUsageEndpoint
  },
): Promise<Response> => {
  const {
    forwardStructuredOutput,
    modelConfig,
    omitTrailingThinkingSignature,
    payload,
    provider,
    providerConfig,
    usageEndpoint,
  } = options
  const openAIPayload = createOpenAICompatiblePayload(
    payload,
    modelConfig,
    providerConfig,
    forwardStructuredOutput,
  )
  debugJson(logger, "provider.messages.openai_compatible.request", {
    payload: openAIPayload,
    provider,
  })

  const drainAbort = new AbortController()
  const upstreamSignal = AbortSignal.any([c.req.raw.signal, drainAbort.signal])

  const upstreamResponse = await forwardProviderChatCompletions(
    providerConfig,
    openAIPayload,
    c.req.raw.headers,
    { clientSignal: upstreamSignal },
  )

  if (!upstreamResponse.ok) {
    logger.error(
      "Failed to create openai-compatible responses",
      upstreamResponse,
    )
    throw new HTTPError(
      "Failed to create openai-compatible responses",
      upstreamResponse,
    )
  }

  const contentType = upstreamResponse.headers.get("content-type") ?? ""
  const isStreamingResponse =
    Boolean(openAIPayload.stream) && contentType.includes("text/event-stream")

  if (isStreamingResponse) {
    return streamOpenAICompatibleProviderMessages({
      baseUrl: providerConfig.baseUrl,
      c,
      modelConfig,
      modelsDevProviderId: providerConfig.modelsDevProviderId,
      onFailureDrainTimeout: () => {
        drainAbort.abort(
          new Error("Failed stream usage drain deadline exceeded"),
        )
      },
      omitTrailingThinkingSignature,
      payload,
      pricingCurrency: providerConfig.pricingCurrency,
      provider,
      upstreamResponse,
      usageEndpoint,
    })
  }

  const jsonBody = (await upstreamResponse.json()) as
    ChatCompletionResponse | ChatCompletionErrorResponse
  return respondOpenAICompatibleProviderMessagesJson(c, {
    baseUrl: providerConfig.baseUrl,
    body: jsonBody,
    modelConfig,
    modelsDevProviderId: providerConfig.modelsDevProviderId,
    payload,
    pricingCurrency: providerConfig.pricingCurrency,
    provider,
    sourceHeaders: upstreamResponse.headers,
    usageEndpoint,
  })
}

const applyOpenAICompatibleBaseOptions = (
  openAIPayload: ChatCompletionsPayload,
  options: {
    isDashScopeProvider: boolean
    payload: AnthropicMessagesPayload
  },
): void => {
  if (options.isDashScopeProvider) {
    applyOpenAICompatibleThinkingBudget(openAIPayload, options.payload)
  } else {
    dropUnsupportedThinkingBudget(openAIPayload)
  }

  if (options.payload.top_k !== undefined) {
    openAIPayload.top_k = options.payload.top_k
  }

  if (openAIPayload.stream) {
    openAIPayload.stream_options = {
      include_usage: true,
    }
  }
}

const applyOpenAICompatibleFinalDefaults = (
  openAIPayload: ChatCompletionsPayload,
  options: {
    contextCache: boolean | undefined
    isDashScopeProvider: boolean
  },
): void => {
  if (
    Array.isArray(openAIPayload.tools)
    && openAIPayload.tools.length > 0
    && !Object.hasOwn(openAIPayload, "parallel_tool_calls")
  ) {
    openAIPayload.parallel_tool_calls = true
  }

  if (options.contextCache ?? options.isDashScopeProvider) {
    applyOpenAICompatibleContextCache(openAIPayload)
  }
}

export const createOpenAICompatiblePayload = (
  payload: AnthropicMessagesPayload,
  modelConfig: ModelConfig | undefined,
  providerConfig: ResolvedProviderConfig,
  forwardStructuredOutput?: boolean,
): ChatCompletionsPayload => {
  const openAIPayload = translateToOpenAI(payload, {
    forwardStructuredOutput,
    supportPdf: getProviderModelPdfSupport(payload.model, providerConfig),
    toolContentSupportType: modelConfig?.toolContentSupportType ?? [],
  })

  const isDashScopeProvider = isDashScopeAliyunProvider(providerConfig)
  applyOpenAICompatibleBaseOptions(openAIPayload, {
    isDashScopeProvider,
    payload,
  })

  logReasoningTextOpaqueDrops({
    messages: openAIPayload.messages,
    model: openAIPayload.model,
    modelConfig,
    providerConfig,
  })
  normalizeOpenAICompatibleReasoningContent(openAIPayload, {
    modelConfig,
    providerConfig,
  })

  const extraBody = modelConfig?.extraBody
  applyOpenAICompatibleRequestOverrides(openAIPayload, {
    extraBody,
    source: payload as unknown as Record<string, unknown>,
  })
  applyMissingExtraBody(openAIPayload, { extraBody })
  applyOpenAICompatibleExtraBodyThinkingBudget(openAIPayload, { extraBody })
  applyMiMoThinking(openAIPayload, payload)
  applyDashScopePreserveThinkingDefault(openAIPayload, providerConfig)
  applyOpenAICompatibleFinalDefaults(openAIPayload, {
    contextCache: modelConfig?.contextCache,
    isDashScopeProvider,
  })

  return openAIPayload
}

export const applyMiMoThinking = (
  payload: ChatCompletionsPayload,
  source: AnthropicMessagesPayload,
): void => {
  if (!/(?:^|\/)mimo(?:[-_.]|$)/i.test(payload.model)) {
    return
  }

  const sourceThinkingType = source.thinking?.type
  const shouldEnableThinking = Boolean(
    payload.reasoning_effort || sourceThinkingType,
  )
  delete payload.reasoning_effort

  if (sourceThinkingType === "disabled") {
    payload.thinking = { type: "disabled" }
    delete payload.thinking_budget
    return
  }

  if (shouldEnableThinking) {
    payload.thinking = { type: "enabled" }
  }
}

const resolveOpenAICompatibleReasoningField = (
  model: string,
  options: {
    modelConfig: ModelConfig | undefined
    providerConfig: ResolvedProviderConfig
  },
): "reasoning" | "reasoning_content" =>
  options.modelConfig?.reasoningField
  ?? getProviderModelConfig(
    options.providerConfig.name,
    model,
    options.providerConfig,
  )?.reasoningField
  ?? "reasoning_content"

const normalizeAssistantReasoningMessage = (
  message: Message,
  reasoningField: "reasoning" | "reasoning_content",
): void => {
  const reasoningText =
    message.reasoning_text ?? message.reasoning_content ?? message.reasoning
  const unusedField: "reasoning" | "reasoning_content" =
    reasoningField === "reasoning" ? "reasoning_content" : "reasoning"
  if (reasoningText) {
    message[reasoningField] ??= reasoningText
  }

  // Send exactly one reasoning field upstream, even when the history
  // message carries an empty value in the field this model does not use
  delete message[unusedField]
  delete message.reasoning_text
  delete message.reasoning_opaque
}

export const normalizeOpenAICompatibleReasoningContent = (
  payload: ChatCompletionsPayload,
  options: {
    modelConfig: ModelConfig | undefined
    providerConfig: ResolvedProviderConfig
  },
): void => {
  // Some models (e.g. opencode-go hy3/hy4) follow the OpenRouter convention
  // and expect the reasoning text in the "reasoning" field of assistant
  // history messages instead of the default "reasoning_content" field
  const reasoningField = resolveOpenAICompatibleReasoningField(
    payload.model,
    options,
  )

  for (const message of payload.messages) {
    if (message.role === "assistant") {
      normalizeAssistantReasoningMessage(message, reasoningField)
    }
  }
}

export const applyOpenAICompatibleRequestOverrides = (
  payload: ChatCompletionsPayload,
  options: {
    extraBody: Record<string, unknown> | undefined
    source: Record<string, unknown>
  },
): void => {
  const allowedKeys = new Set(Object.keys(options.extraBody ?? {}))
  for (const key of allowedKeys) {
    if (Object.hasOwn(options.source, key)) {
      payload[key] = options.source[key]
    }
  }
}

type GuardedChatStreamEvent =
  ReturnType<typeof guardChatCompletionsStream> extends (
    AsyncGenerator<infer T>
  ) ?
    T
  : never

interface OpenAICompatibleMessagesStreamContext {
  provider: string
  stream: SSEStreamingApi
  recordUsage: (
    usage: UsageTokens,
    copilotUsage?: CopilotUsageTokens | null,
  ) => void
  upstreamResponse: Response
  onFailureDrainTimeout?: () => void
  omitTrailingThinkingSignature?: boolean
  usage: UsageTokens
  copilotUsage?: CopilotUsageTokens
  failure?: ChatCompletionFailure
  terminalEvent?: AnthropicMessageDeltaEvent
  failureDrainTimedOut: boolean
  streamState: AnthropicStreamState
}

const accumulateOpenAICompatibleUsage = (
  context: OpenAICompatibleMessagesStreamContext,
  parsed: ChatCompletionChunk,
): void => {
  if (parsed.usage) {
    context.usage = mergeAnthropicUsage(
      context.usage,
      normalizeOpenAIUsage(parsed.usage),
    )
  }
  if (parsed.copilot_usage) {
    context.copilotUsage = mergeCopilotUsage(
      context.copilotUsage ?? {},
      copilotUsageToTokens(parsed.copilot_usage),
    )
  }
}

const writeAnthropicSseEvent = async (
  stream: SSEStreamingApi,
  event: AnthropicStreamEventData,
): Promise<void> => {
  const eventData = JSON.stringify(event)
  if (event.type !== "error") {
    debugLazy(logger, () => [
      "provider.messages.openai_compatible.translated_event:",
      eventData,
    ])
  }
  await writeSSEIfConnected(stream, {
    event: event.type,
    data: eventData,
  })
}

const forwardTranslatedChunkEvents = async (
  context: OpenAICompatibleMessagesStreamContext,
  parsed: ChatCompletionChunk,
): Promise<void> => {
  const translatedEvents = translateChunkToAnthropicEvents(
    parsed,
    context.streamState,
    {
      omitTrailingThinkingSignature: context.omitTrailingThinkingSignature,
    },
  )
  for (const event of translatedEvents) {
    // A finish can still be followed by usage or failure.
    if (event.type === "message_delta") {
      context.terminalEvent = event
      continue
    }
    if (event.type === "message_stop") {
      continue
    }
    await writeAnthropicSseEvent(context.stream, event)
  }
}

const handleOpenAICompatibleStreamEvent = async (
  context: OpenAICompatibleMessagesStreamContext,
  guarded: GuardedChatStreamEvent,
): Promise<void> => {
  if (guarded.failure) {
    context.failure = guarded.failure
    logger.warn("provider.messages.openai_compatible.generation_failed", {
      provider: context.provider,
      type: guarded.failure.type,
      code: guarded.failure.code,
      message: guarded.failure.message,
      failureDrainTimedOut: context.failureDrainTimedOut,
    })
    return
  }

  const { message: chunk, completion: parsed } = guarded
  if (chunk.event === "ping") {
    await writeSSEIfConnected(context.stream, {
      event: "ping",
      data: '{"type":"ping"}',
    })
    return
  }
  if (!parsed || !chunk.data || chunk.data === "[DONE]") {
    return
  }

  logger.debug(
    "provider.messages.openai_compatible.raw_stream_event:",
    chunk.data,
  )
  recordChatCompletionFirstToken(parsed)
  accumulateOpenAICompatibleUsage(context, parsed)
  await forwardTranslatedChunkEvents(context, parsed)
}

const flushOpenAICompatibleStreamEnd = async (
  context: OpenAICompatibleMessagesStreamContext,
): Promise<void> => {
  const finalEvents = flushPendingAnthropicStreamEvents(
    context.streamState,
    context.failure,
  )
  if (!context.failure && finalEvents.length === 0 && context.terminalEvent) {
    finalEvents.push(context.terminalEvent, { type: "message_stop" })
  }
  for (const event of finalEvents) {
    await writeAnthropicSseEvent(context.stream, event)
  }

  if (
    !context.streamState.messageCompleted
    && !context.streamState.failureEmitted
  ) {
    logger.warn("provider.messages.openai_compatible.stream_incomplete:", {
      provider: context.provider,
    })
    const errorEvent = translateErrorToAnthropicErrorEvent()
    await writeSSEIfConnected(context.stream, {
      event: errorEvent.type,
      data: JSON.stringify(errorEvent),
    })
  }
}

const pumpOpenAICompatibleMessagesStream = async (
  context: OpenAICompatibleMessagesStreamContext,
): Promise<void> => {
  try {
    try {
      for await (const guarded of guardChatCompletionsStream(
        createResponsesHttpEventStream(context.upstreamResponse),
        {
          reportPostFinishErrors: true,
          onFailureDrainTimeout: () => {
            context.failureDrainTimedOut = true
            context.onFailureDrainTimeout?.()
          },
        },
      )) {
        await handleOpenAICompatibleStreamEvent(context, guarded)
      }
    } catch {
      logger.warn("provider.messages.openai_compatible.stream_interrupted:", {
        provider: context.provider,
      })
    }

    await flushOpenAICompatibleStreamEnd(context)
  } finally {
    try {
      context.recordUsage(context.usage, context.copilotUsage)
    } finally {
      if (!context.stream.closed) {
        await context.stream.close()
      }
    }
  }
}

export const streamOpenAICompatibleProviderMessages = ({
  baseUrl,
  c,
  modelConfig,
  modelsDevProviderId,
  onFailureDrainTimeout,
  omitTrailingThinkingSignature,
  payload,
  pricingCurrency,
  provider,
  upstreamResponse,
  usageEndpoint,
}: {
  baseUrl?: string
  c: Context
  modelConfig: ModelConfig | undefined
  modelsDevProviderId?: string
  onFailureDrainTimeout?: () => void
  omitTrailingThinkingSignature?: boolean
  payload: AnthropicMessagesPayload
  pricingCurrency: string | undefined
  provider: string
  upstreamResponse: Response
  usageEndpoint?: TokenUsageEndpoint
}): Response => {
  logger.debug("provider.messages.openai_compatible.streaming")
  applyForwardableResponseHeaders(c, upstreamResponse.headers)
  if (omitTrailingThinkingSignature) {
    logger.debug(
      "provider.messages.openai_compatible.omit_trailing_thinking_signature",
    )
  }
  const recordUsage = createProviderMessagesUsageRecorder(
    payload,
    provider,
    modelConfig,
    pricingCurrency,
    usageEndpoint,
    { baseUrl, modelsDevProviderId },
  )
  return streamGeneratedMessages(c, (stream) =>
    pumpOpenAICompatibleMessagesStream({
      failureDrainTimedOut: false,
      omitTrailingThinkingSignature,
      onFailureDrainTimeout,
      provider,
      recordUsage,
      stream,
      streamState: {
        messageStartSent: false,
        messageCompleted: false,
        contentBlockIndex: 0,
        contentBlockOpen: false,
        toolCalls: {},
        thinkingBlockOpen: false,
      },
      upstreamResponse,
      usage: {},
    }),
  )
}

export const parseOpenAICompatibleStreamChunk = (
  data: string,
): ChatCompletionChunk | null => {
  try {
    return JSON.parse(data) as ChatCompletionChunk
  } catch (error) {
    logger.error("provider.messages.openai_compatible.parse_chunk_error", {
      data,
      error,
    })
    return null
  }
}

export const respondOpenAICompatibleProviderMessagesJson = (
  _c: Context,
  options: {
    baseUrl?: string
    body: ChatCompletionResponse | ChatCompletionErrorResponse
    modelConfig: ModelConfig | undefined
    modelsDevProviderId?: string
    payload: AnthropicMessagesPayload
    pricingCurrency: string | undefined
    provider: string
    sourceHeaders?: Headers | null
    usageEndpoint?: TokenUsageEndpoint
  },
): Response => {
  const {
    baseUrl,
    body,
    modelConfig,
    modelsDevProviderId,
    payload,
    pricingCurrency,
    provider,
    sourceHeaders,
    usageEndpoint,
  } = options
  const recordUsage = createProviderMessagesUsageRecorder(
    payload,
    provider,
    modelConfig,
    pricingCurrency,
    usageEndpoint,
    { baseUrl, modelsDevProviderId },
  )
  recordUsage(
    normalizeOpenAIUsage(body.usage),
    copilotUsageToTokens(body.copilot_usage),
  )
  const failure = getChatCompletionFailure(body)
  if (failure) {
    logger.warn("provider.messages.openai_compatible.generation_failed", {
      provider,
      type: failure.type,
      code: failure.code,
      message: failure.message,
    })
    return jsonWithForwardedHeaders(
      translateErrorToAnthropicErrorEvent(failure),
      sourceHeaders,
      { status: 502 },
    )
  }

  const anthropicResponse = translateToAnthropic(body as ChatCompletionResponse)
  debugJson(
    logger,
    "provider.messages.openai_compatible.no_stream result:",
    anthropicResponse,
  )
  return jsonWithForwardedHeaders(anthropicResponse, sourceHeaders)
}
