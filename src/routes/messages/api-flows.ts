import type {
  ChatCompletionsFlowOptions,
  MessagesFlowOptions,
  ProduceChatMessages,
  RenderChatMessagesStream,
  ResponsesFlowOptions,
} from "~/services/execution/messages"
import type { Context } from "hono"
import type { ConsolaInstance } from "consola"

import { streamSSE, type SSEStreamingApi } from "hono/streaming"

import type { Model } from "@copilot-api/core/types/models"
import type { State } from "@copilot-api/runtime/state"

import {
  getChatCompletionFailure,
  guardChatCompletionsStream,
  type ChatCompletionFailure,
} from "~/lib/http/chat-completions-stream"
import { getRawProviderConfig } from "@copilot-api/runtime/config"
import { HTTPError } from "~/lib/http/error"
import {
  streamGeneratedMessages,
  withoutMessagesSafeguards,
} from "~/lib/http/messages-safeguards"
import {
  recordAnthropicFirstToken,
  recordChatCompletionFirstToken,
  recordResponsesFirstToken,
} from "~/lib/http/first-token"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import {
  debugJson,
  debugLazy,
  getAttachedPremiumInfo,
  writeStreamLog,
} from "~/lib/logger"
import { getReasoningReplayIdentity } from "~/lib/reasoning-replay"
import { readResponsesStreamEvent } from "~/lib/http/responses-stream-event"
import { writeSSEIfConnected } from "~/lib/http/sse"
import { resolveResponsesToolSearchName } from "~/lib/cli/tool-search"
import {
  applyForwardableResponseHeaders,
  getAttachedResponseHeaders,
  jsonWithForwardedHeaders,
} from "~/lib/response-headers"
import {
  createCopilotTokenUsageRecorder,
  mergeAnthropicUsage,
  mergeCopilotUsage,
  nonEmptyCopilotUsageTokens,
  normalizeAnthropicUsage,
  normalizeOpenAIUsage,
  normalizeOptionalToken,
  normalizeResponsesUsage,
  type CopilotUsageTokens,
  type TokenUsageEndpoint,
  type UsageTokens,
  type UsageRecorder,
} from "~/lib/token-usage"
import { isAsyncIterable, isResponsesStream } from "~/lib/utils"
import {
  buildErrorEvent,
  createResponsesStreamState,
  translateResponsesStreamEvent,
} from "~/protocols/messages-responses/responses-stream-to-messages"
import { translateResponsesResultToAnthropic } from "~/protocols/messages-responses/responses-adapter"
import {
  applyResponsesApiContextManagement,
  compactInputByLatestCompaction,
  getResponsesTransportForModel,
  getResponsesRequestOptions,
} from "~/services/execution/responses/utils"
import type {
  ChatCompletionChunk,
  ChatCompletionErrorResponse,
  ChatCompletionResponse,
  ChatCompletionsPayload,
} from "~/lib/types/chat-completions"
import type {
  ResponsesResult,
  ResponseStreamEvent,
} from "~/lib/types/responses"
import {
  applyCopilotContextCache,
  isCopilotGeminiModel,
} from "~/services/copilot/context-cache"
import { isCodexClient } from "~/lib/cli/user-agent"
import { createChatCompletions as createCopilotChatCompletions } from "~/services/copilot/create-chat-completions"
import {
  createMessages as createCopilotMessages,
  hasThinkingDisplayUpdatesBeta,
} from "~/services/copilot/create-messages"
import { createResponses as createCopilotResponses } from "~/services/copilot/create-responses"
import { resolveCopilotRequestRuntime } from "~/services/copilot/runtime"
import { peekResponsesStreamForFailover } from "~/services/upstream-failover"

import {
  type AnthropicMessagesPayload,
  type AnthropicMessageDeltaEvent,
  type AnthropicStreamEventData,
  type AnthropicStreamState,
  type CopilotUsage,
} from "~/lib/types/anthropic"
import { resolveResponsesStreamCopilotUsage } from "./local-behavior"
import {
  translateAnthropicMessagesToResponsesPayload,
  translateToOpenAI,
} from "~/services/routing/translate-request"
import { translateToAnthropic } from "~/protocols/messages-chat/translation"
import { prepareMessagesApiPayload } from "~/services/execution/messages-preprocess"
import {
  flushPendingAnthropicStreamEvents,
  translateChunkToAnthropicEvents,
  translateErrorToAnthropicErrorEvent,
} from "~/protocols/messages-chat/stream"

// 只有上游流正常结束才打印 ✓；失败或取消只结束数字行。
const finishMessagesStreamLog = ({
  response,
  model,
  chunks,
  completed,
}: {
  response: unknown
  model: string
  chunks: number
  completed: boolean
}): void => {
  if (!completed) {
    if (chunks > 0) {
      writeStreamLog({ model, chunks, done: false }, true)
    }
    return
  }
  const premium = getAttachedPremiumInfo(response)
  writeStreamLog({ model, chunks, done: true, premium }, true)
}

export const messagesApiFlowDependencies = {
  createChatCompletions: createCopilotChatCompletions,
  createMessages: createCopilotMessages,
  createResponses: createCopilotResponses,
  getRawProviderConfig,
}

const assertStructuredOutputSupport = (
  payload: AnthropicMessagesPayload,
  selectedModel: Model | undefined,
  forwardStructuredOutput: boolean | undefined,
): void => {
  if (
    forwardStructuredOutput
    && payload.output_config?.format
    && selectedModel?.capabilities.supports.structured_outputs === false
  ) {
    const message = `Model '${selectedModel.id}' does not support structured JSON schema output`
    throw new HTTPError(
      message,
      Response.json(
        {
          error: {
            type: "invalid_request_error",
            message,
          },
        },
        { status: 400 },
      ),
    )
  }
}

// Copilot's /chat/completions endpoint rejects `file` content parts even when
// model metadata advertises `application/pdf`, so only enable PDF files when
// explicitly opted in via per-model config.
const getCopilotChatCompletionsPdfSupport = (
  modelId: string,
  selectedModel?: Model,
): boolean => {
  const copilotConfig = messagesApiFlowDependencies.getRawProviderConfig(
    GITHUB_COPILOT_PROVIDER,
  )
  const rawId = selectedModel?.id ?? modelId
  const modelConfig =
    copilotConfig?.models?.[rawId] ?? copilotConfig?.models?.[modelId]
  return modelConfig?.supportPdf === true
}

type GuardedChatStreamEvent =
  ReturnType<typeof guardChatCompletionsStream> extends (
    AsyncGenerator<infer Event>
  ) ?
    Event
  : never

type CopilotChatStream = Extract<
  Awaited<ReturnType<typeof createCopilotChatCompletions>>,
  AsyncIterable<unknown>
>

type CopilotResponsesStream = Extract<
  Awaited<ReturnType<typeof createCopilotResponses>>,
  AsyncIterable<unknown>
>

type CopilotResponsesStreamChunk =
  CopilotResponsesStream extends AsyncIterable<infer Chunk> ? Chunk : never

type CopilotMessagesStream = Extract<
  Awaited<ReturnType<typeof createCopilotMessages>>,
  AsyncIterable<unknown>
>

type CopilotMessagesStreamEvent =
  CopilotMessagesStream extends AsyncIterable<infer Event> ? Event : never

interface AnthropicEventWriter {
  stream: SSEStreamingApi
  logger: ConsolaInstance
}

interface NonStreamingChatResultContext {
  logger: ConsolaInstance
  sourceHeaders: Headers | null
  recordUsage: UsageRecorder
}

interface StreamMessagesViaChatOptions {
  response: CopilotChatStream
  sourceHeaders: Headers | null
  logger: ConsolaInstance
  model: string
  drainAbort: AbortController
  recordUsage: UsageRecorder
  omitTrailingThinkingSignature?: boolean
  renderStream?: RenderChatMessagesStream
}

interface MessagesChatStreamSession extends Omit<
  AnthropicEventWriter,
  "stream"
> {
  emit: Parameters<ProduceChatMessages>[0]
  isAborted: () => boolean
  model: string
  response: CopilotChatStream
  clientSignal: AbortSignal | undefined
  recordUsage: UsageRecorder
  omitTrailingThinkingSignature?: boolean
  streamState: AnthropicStreamState
  usage: UsageTokens
  copilotUsage: CopilotUsageTokens
  failure: ChatCompletionFailure | undefined
  deferAllTerminalEvents: boolean
  terminalEvent: AnthropicMessageDeltaEvent | undefined
  chunks: number
  streamInterrupted: boolean
  loopCompleted: boolean
  failureDrainTimedOut: boolean
}

interface NonStreamingResponsesResultContext {
  logger: ConsolaInstance
  anthropicPayload: AnthropicMessagesPayload
  sourceHeaders: Headers | null
  recordUsage: UsageRecorder
}

interface StreamMessagesViaResponsesOptions {
  response: CopilotResponsesStream
  stream: CopilotResponsesStream
  sourceHeaders: Headers | null
  logger: ConsolaInstance
  anthropicPayload: AnthropicMessagesPayload
  responsesModel: string
  recordUsage: UsageRecorder
  drainAbort: AbortController
}

interface MessagesResponsesStreamSession extends AnthropicEventWriter {
  model: string
  response: CopilotResponsesStream
  clientSignal: AbortSignal | undefined
  recordUsage: UsageRecorder
  streamState: ReturnType<typeof createResponsesStreamState>
  usage: UsageTokens
  copilotUsage: CopilotUsageTokens | null
  responseUsage: NonNullable<Parameters<typeof normalizeResponsesUsage>[0]>
  chunks: number
  terminalEventType: ResponseStreamEvent["type"] | undefined
  loopCompleted: boolean
  failureEvents: Array<AnthropicStreamEventData> | undefined
  failureDrainTimedOut: boolean
}

interface StreamNativeMessagesOptions {
  response: CopilotMessagesStream
  sourceHeaders: Headers | null
  logger: ConsolaInstance
  model: string
  recordUsage: UsageRecorder
}

interface NativeMessagesStreamSession extends AnthropicEventWriter {
  model: string
  response: CopilotMessagesStream
  clientSignal: AbortSignal | undefined
  recordUsage: UsageRecorder
  usage: UsageTokens
  copilotUsage: CopilotUsageTokens | null
  chunks: number
  messageStopSeen: boolean
  errorSeen: boolean
  streamInterrupted: boolean
}

const TERMINAL_RESPONSES_EVENT_TYPES = new Set<ResponseStreamEvent["type"]>([
  "response.completed",
  "response.failed",
  "response.incomplete",
])

const writeAnthropicStreamEvent = async (
  writer: AnthropicEventWriter | MessagesChatStreamSession,
  event: AnthropicStreamEventData,
): Promise<void> => {
  if ("emit" in writer) {
    if (event.type !== "error") {
      debugLazy(writer.logger, () => [
        "Translated Anthropic event:",
        JSON.stringify(event),
      ])
    }
    await writer.emit(event)
    return
  }
  const eventData = JSON.stringify(event)
  if (event.type !== "error") {
    debugLazy(writer.logger, () => ["Translated Anthropic event:", eventData])
  }
  await writeSSEIfConnected(writer.stream, {
    event: event.type,
    data: eventData,
  })
}

const prepareOpenAIPayloadForMessages = (
  anthropicPayload: AnthropicMessagesPayload,
  selectedModel: Model | undefined,
  forwardStructuredOutput: boolean | undefined,
  runtime: State,
): ChatCompletionsPayload => {
  assertStructuredOutputSupport(
    anthropicPayload,
    selectedModel,
    forwardStructuredOutput,
  )
  const openAIPayload = translateToOpenAI(anthropicPayload, {
    forwardStructuredOutput,
    supportPdf: getCopilotChatCompletionsPdfSupport(
      anthropicPayload.model,
      selectedModel,
    ),
    validateReasoningEffort:
      selectedModel?.capabilities?.supports?.reasoning_effort !== undefined,
    reasoningEffortSupport:
      selectedModel?.capabilities?.supports?.reasoning_effort,
  })
  applyCopilotContextCache(
    openAIPayload,
    isCopilotGeminiModel(openAIPayload.model, runtime) ? "gemini" : "legacy",
  )
  return openAIPayload
}

const handleNonStreamingChatResult = (
  context: NonStreamingChatResultContext,
  response: ChatCompletionResponse | ChatCompletionErrorResponse,
): Response => {
  context.recordUsage(
    normalizeOpenAIUsage(response.usage),
    response.copilot_usage,
  )
  const failure = getChatCompletionFailure(response)
  if (failure) {
    context.logger.warn("Chat completions generation failed", {
      type: failure.type,
      code: failure.code,
      message: failure.message,
    })
    return jsonWithForwardedHeaders(
      translateErrorToAnthropicErrorEvent(failure),
      context.sourceHeaders,
      { status: 502 },
    )
  }
  debugJson(context.logger, "Non-streaming response from Copilot:", response)
  const anthropicResponse = translateToAnthropic(
    response as ChatCompletionResponse,
  )
  debugJson(context.logger, "Translated Anthropic response:", anthropicResponse)
  return jsonWithForwardedHeaders(anthropicResponse, context.sourceHeaders)
}

const mergeMessagesChatUsage = (
  session: MessagesChatStreamSession,
  chunk: ChatCompletionChunk,
): void => {
  if (chunk.usage) {
    session.usage = mergeAnthropicUsage(
      session.usage,
      normalizeOpenAIUsage(chunk.usage),
    )
  }
  if (chunk.copilot_usage) {
    session.copilotUsage = mergeCopilotUsage(
      session.copilotUsage,
      chunk.copilot_usage,
    )
  }
}

const emitMessagesChatEvents = async (
  session: MessagesChatStreamSession,
  events: ReadonlyArray<AnthropicStreamEventData>,
): Promise<void> => {
  for (const event of events) {
    if (event.type === "message_delta") {
      if (
        session.deferAllTerminalEvents
        || event.delta.stop_reason === "tool_use"
      ) {
        session.terminalEvent = event
        continue
      }
      session.terminalEvent = undefined
    }
    if (event.type === "message_stop" && session.terminalEvent) {
      continue
    }
    await writeAnthropicStreamEvent(session, event)
  }
}

const processMessagesChatStreamEvent = async (
  session: MessagesChatStreamSession,
  guarded: GuardedChatStreamEvent,
): Promise<void> => {
  if (guarded.failure) {
    session.failure = guarded.failure
    session.streamInterrupted = true
    session.logger.warn("Chat completions generation failed", {
      type: guarded.failure.type,
      code: guarded.failure.code,
      message: guarded.failure.message,
      failureDrainTimedOut: session.failureDrainTimedOut,
    })
    return
  }
  const { message: rawEvent, completion: chunk } = guarded
  if (!chunk || !rawEvent.data || rawEvent.data === "[DONE]") {
    return
  }
  debugJson(session.logger, "Copilot raw stream event:", rawEvent)
  session.chunks += 1
  writeStreamLog({ model: session.model, chunks: session.chunks, done: false })
  recordChatCompletionFirstToken(chunk)
  mergeMessagesChatUsage(session, chunk)
  const events = translateChunkToAnthropicEvents(chunk, session.streamState, {
    omitTrailingThinkingSignature: session.omitTrailingThinkingSignature,
  })
  await emitMessagesChatEvents(session, events)
}

const flushMessagesChatStream = async (
  session: MessagesChatStreamSession,
): Promise<void> => {
  if (session.streamInterrupted && !session.failure && session.terminalEvent) {
    session.terminalEvent = undefined
    session.streamState.messageCompleted = false
  }

  const finalEvents = flushPendingAnthropicStreamEvents(
    session.streamState,
    session.failure,
  )
  if (
    !session.failure
    && !session.streamInterrupted
    && finalEvents.length === 0
    && session.terminalEvent
  ) {
    const terminalEvent = { ...session.terminalEvent }
    const latestUsage = session.streamState.latestUsage
    if (latestUsage) {
      terminalEvent.usage = { ...terminalEvent.usage, ...latestUsage }
    }
    const mergedCopilotUsage = nonEmptyCopilotUsageTokens(session.copilotUsage)
    if (mergedCopilotUsage !== null) {
      terminalEvent.copilot_usage = {
        ...terminalEvent.copilot_usage,
        ...mergedCopilotUsage,
      }
    }
    finalEvents.push(terminalEvent, { type: "message_stop" })
  }
  for (const event of finalEvents) {
    await writeAnthropicStreamEvent(session, event)
  }

  if (
    !session.streamState.messageCompleted
    && !session.streamState.failureEmitted
  ) {
    session.logger.warn(
      "Chat completions stream ended without completion; sending error event",
    )
    const errorEvent = translateErrorToAnthropicErrorEvent()
    await writeAnthropicStreamEvent(session, errorEvent)
  }
}

const finalizeMessagesChatStream = (
  session: MessagesChatStreamSession,
): void => {
  session.recordUsage(session.usage, session.copilotUsage)
  finishMessagesStreamLog({
    response: session.response,
    model: session.model,
    chunks: session.chunks,
    completed:
      session.loopCompleted
      && session.streamState.messageCompleted
      && !session.streamInterrupted
      && !session.isAborted()
      && !session.clientSignal?.aborted,
  })
}

const streamMessagesViaChat = (
  c: Context,
  options: StreamMessagesViaChatOptions,
) => {
  options.logger.debug("Streaming response from Copilot")
  if (options.omitTrailingThinkingSignature) {
    options.logger.debug(
      "Omitting trailing finish-chunk thinking signature for Claude print-mode stream",
    )
  }
  applyForwardableResponseHeaders(c, options.sourceHeaders)
  const clientSignal = c.req?.raw?.signal
  let outputStream: SSEStreamingApi | undefined
  const produce: ProduceChatMessages = async (emit) => {
    const session: MessagesChatStreamSession = {
      emit,
      isAborted: () => outputStream?.aborted ?? false,
      logger: options.logger,
      model: options.model,
      response: options.response,
      clientSignal,
      recordUsage: options.recordUsage,
      omitTrailingThinkingSignature: options.omitTrailingThinkingSignature,
      usage: {},
      copilotUsage: {},
      failure: undefined,
      // /v1/messages waits for upstream drain to preserve post-finish errors,
      // interruptions, and late copilot_usage. The Responses bridge closes client
      // SSE promptly on ordinary stop while continuing to drain usage.
      deferAllTerminalEvents: !options.renderStream,
      terminalEvent: undefined,
      chunks: 0,
      streamInterrupted: false,
      loopCompleted: false,
      failureDrainTimedOut: false,
      streamState: {
        messageStartSent: false,
        messageCompleted: false,
        contentBlockIndex: 0,
        contentBlockOpen: false,
        toolCalls: {},
        thinkingBlockOpen: false,
      },
    }

    try {
      try {
        for await (const guarded of guardChatCompletionsStream(
          options.response,
          {
            reportPostFinishErrors: true,
            onFailureDrainTimeout: () => {
              session.failureDrainTimedOut = true
              options.drainAbort.abort(
                new Error("Failed stream usage drain deadline exceeded"),
              )
            },
          },
        )) {
          await processMessagesChatStreamEvent(session, guarded)
        }
      } catch (error) {
        session.streamInterrupted = true
        session.logger.warn("Chat completions stream interrupted:", error)
      }
      await flushMessagesChatStream(session)
      session.loopCompleted = true
    } finally {
      finalizeMessagesChatStream(session)
    }
  }
  if (options.renderStream) return options.renderStream(produce)
  return streamGeneratedMessages(c, async (stream) => {
    outputStream = stream
    try {
      await produce(async (event) => {
        await writeSSEIfConnected(stream, {
          event: event.type,
          data: JSON.stringify(event),
        })
      })
    } finally {
      if (!stream.closed) await stream.close()
    }
  })
}

export const handleWithChatCompletions = async (
  c: Context,
  anthropicPayload: AnthropicMessagesPayload,
  options: ChatCompletionsFlowOptions,
) => {
  const {
    logger,
    selectedModel,
    subagentMarker,
    requestId,
    sessionId,
    compactType,
    forwardStructuredOutput,
    omitTrailingThinkingSignature,
  } = options
  const runtime = await resolveCopilotRequestRuntime(c.req?.raw?.signal)
  const openAIPayload = prepareOpenAIPayloadForMessages(
    anthropicPayload,
    selectedModel,
    forwardStructuredOutput,
    runtime,
  )
  debugJson(logger, "Translated OpenAI request payload:", openAIPayload)

  const drainAbort = new AbortController()
  const clientSignal = c.req?.raw?.signal
  const upstreamSignal =
    clientSignal ?
      AbortSignal.any([clientSignal, drainAbort.signal])
    : drainAbort.signal

  const recordUsage = createCopilotUsageRecorder({
    endpoint: options.usageEndpoint ?? "chat_completions",
    fallbackSessionId: sessionId,
    model: openAIPayload.model,
  })
  const response = await messagesApiFlowDependencies.createChatCompletions(
    openAIPayload,
    {
      clientSignal: upstreamSignal,
      subagentMarker,
      requestId,
      sessionId,
      compactType,
      applyResponsesBodyLimit:
        options.usageEndpoint === "responses"
        && isCodexClient(c.req.raw.headers),
    },
  )
  const sourceHeaders = getAttachedResponseHeaders(response)

  if (!isAsyncIterable(response)) {
    return handleNonStreamingChatResult(
      { logger, sourceHeaders, recordUsage },
      response,
    )
  }

  return streamMessagesViaChat(c, {
    response,
    sourceHeaders,
    logger,
    model: openAIPayload.model,
    drainAbort,
    recordUsage,
    omitTrailingThinkingSignature,
    renderStream: options.renderStream,
  })
}

const parseResponsesStreamEvent = (
  chunk: CopilotResponsesStreamChunk,
  logger: ConsolaInstance,
): ResponseStreamEvent | null => {
  try {
    return readResponsesStreamEvent(chunk)
  } catch (error) {
    logger.warn(
      "Responses stream event is not valid JSON; stopping translation",
      error,
    )
    return null
  }
}

const updateResponsesStreamUsage = (
  session: MessagesResponsesStreamSession,
  responseEvent: ResponseStreamEvent,
): void => {
  if (!("response" in responseEvent)) {
    return
  }
  const nextUsage = responseEvent.response.usage
  if (nextUsage) {
    session.responseUsage = {
      ...session.responseUsage,
      ...nextUsage,
      input_tokens_details: {
        ...session.responseUsage.input_tokens_details,
        ...nextUsage.input_tokens_details,
      },
    }
  }
  const resolvedCopilotUsage = resolveResponsesStreamCopilotUsage(responseEvent)
  session.usage = mergeAnthropicUsage(session.usage, {
    ...(nextUsage ? normalizeResponsesUsage(session.responseUsage) : {}),
    cache_creation_input_tokens: normalizeOptionalToken(
      session.responseUsage.input_tokens_details?.cache_write_tokens,
    ),
    total_nano_aiu: resolvedCopilotUsage.totalNanoAiu,
  })
  if (resolvedCopilotUsage.copilotUsage) {
    const copilotUsage = mergeCopilotUsage(
      responseEvent.response.copilot_usage ?? {},
      "copilot_usage" in responseEvent ?
        (responseEvent.copilot_usage ?? {})
      : {},
    )
    session.copilotUsage = mergeCopilotUsage(session.copilotUsage ?? {}, {
      ...copilotUsage,
      total_nano_aiu: resolvedCopilotUsage.totalNanoAiu,
    })
  }
}

const processMessagesResponsesChunk = async (
  session: MessagesResponsesStreamSession,
  chunk: CopilotResponsesStreamChunk,
): Promise<boolean> => {
  session.chunks += 1
  writeStreamLog({ model: session.model, chunks: session.chunks, done: false })
  if (chunk.event === "ping") {
    if (!session.failureEvents) {
      await writeSSEIfConnected(session.stream, {
        event: "ping",
        data: '{"type":"ping"}',
      })
    }
    return false
  }
  const data = chunk.data
  if (!data || data === "[DONE]") return false
  debugLazy(session.logger, () => ["Responses raw stream event:", data])
  const responseEvent = parseResponsesStreamEvent(chunk, session.logger)
  if (!responseEvent) return true
  recordResponsesFirstToken(responseEvent)
  updateResponsesStreamUsage(session, responseEvent)
  if (session.failureEvents) return false
  if (TERMINAL_RESPONSES_EVENT_TYPES.has(responseEvent.type)) {
    session.terminalEventType = responseEvent.type
  }
  const events = translateResponsesStreamEvent(
    responseEvent,
    session.streamState,
  )
  if (
    responseEvent.type === "response.failed"
    || responseEvent.type === "error"
  ) {
    session.terminalEventType = responseEvent.type
    session.failureEvents = events
    session.logger.warn("Responses generation failed", {
      type: responseEvent.type,
    })
    return false
  }
  for (const event of events) {
    if (event.type === "message_delta") {
      event.copilot_usage = session.copilotUsage ?? event.copilot_usage
    }
    await writeAnthropicStreamEvent(session, event)
  }
  if (session.streamState.messageCompleted) {
    session.logger.debug("Message completed, ending stream")
    return true
  }
  return false
}

const finalizeMessagesResponsesStream = async (
  session: MessagesResponsesStreamSession,
): Promise<void> => {
  try {
    session.recordUsage(session.usage, session.copilotUsage)
    finishMessagesStreamLog({
      response: session.response,
      model: session.model,
      chunks: session.chunks,
      completed:
        session.loopCompleted
        && session.terminalEventType === "response.completed"
        && !session.failureEvents
        && !session.stream.aborted
        && !session.clientSignal?.aborted,
    })
  } finally {
    if (!session.stream.closed) {
      await session.stream.close()
    }
  }
}

const streamMessagesViaResponses = (
  c: Context,
  options: StreamMessagesViaResponsesOptions,
) => {
  options.logger.debug("Streaming response from Copilot (Responses API)")
  applyForwardableResponseHeaders(c, options.sourceHeaders)
  const clientSignal = c.req?.raw?.signal
  return streamGeneratedMessages(c, async (stream) => {
    const session: MessagesResponsesStreamSession = {
      stream,
      logger: options.logger,
      model: options.responsesModel,
      response: options.response,
      clientSignal,
      recordUsage: options.recordUsage,
      streamState: createResponsesStreamState({
        toolSearchName: resolveResponsesToolSearchName({
          model: options.anthropicPayload.model,
          tools: options.anthropicPayload.tools,
        }),
      }),
      usage: {},
      copilotUsage: null,
      responseUsage: {},
      chunks: 0,
      terminalEventType: undefined,
      loopCompleted: false,
      failureEvents: undefined,
      failureDrainTimedOut: false,
    }
    let failureDrainTimer: NodeJS.Timeout | undefined
    try {
      try {
        for await (const chunk of options.stream) {
          if (session.failureDrainTimedOut) break
          if (await processMessagesResponsesChunk(session, chunk)) break
          if (session.failureEvents && failureDrainTimer === undefined) {
            failureDrainTimer = setTimeout(() => {
              session.failureDrainTimedOut = true
              session.logger.warn(
                "Responses failed-stream usage drain deadline exceeded",
              )
              options.drainAbort.abort(
                new Error(
                  "Failed Responses stream usage drain deadline exceeded",
                ),
              )
            }, 2000)
          }
        }
        session.loopCompleted = !session.failureDrainTimedOut
      } catch (error) {
        session.logger.warn("Responses stream interrupted:", error)
      }
      if (session.failureEvents) {
        for (const event of session.failureEvents) {
          if (event.type === "error" && session.streamState.messageStartSent) {
            await writeAnthropicStreamEvent(session, {
              type: "message_delta",
              delta: { stop_reason: null, stop_sequence: null },
              copilot_usage: session.copilotUsage,
              usage: {
                input_tokens: normalizeOptionalToken(
                  session.usage.input_tokens,
                ),
                output_tokens:
                  normalizeOptionalToken(session.usage.output_tokens) ?? 0,
                cache_creation_input_tokens: normalizeOptionalToken(
                  session.usage.cache_creation_input_tokens,
                ),
                cache_read_input_tokens: normalizeOptionalToken(
                  session.usage.cache_read_input_tokens,
                ),
              },
            })
          }
          await writeAnthropicStreamEvent(session, event)
        }
      }
      if (!session.streamState.messageCompleted) {
        session.logger.warn(
          "Responses stream ended without completion; sending error event",
        )
        const errorEvent = buildErrorEvent(
          "Responses stream ended without completion, retry your request.",
        )
        await writeSSEIfConnected(stream, {
          event: errorEvent.type,
          data: JSON.stringify(errorEvent),
        })
      }
    } finally {
      if (failureDrainTimer !== undefined) clearTimeout(failureDrainTimer)
      await finalizeMessagesResponsesStream(session)
    }
  })
}

const handleNonStreamingResponsesResult = (
  context: NonStreamingResponsesResultContext,
  responsesResult: ResponsesResult,
): Response => {
  debugJson(context.logger, "Non-streaming Responses result:", responsesResult)
  const anthropicResponse = translateResponsesResultToAnthropic(
    responsesResult,
    {
      toolSearchName: resolveResponsesToolSearchName({
        model: context.anthropicPayload.model,
        tools: context.anthropicPayload.tools,
      }),
    },
  )
  context.recordUsage(
    {
      ...normalizeResponsesUsage(responsesResult.usage),
      total_nano_aiu: normalizeOptionalToken(
        responsesResult.copilot_usage?.total_nano_aiu,
      ),
    },
    responsesResult.copilot_usage,
  )
  debugJson(context.logger, "Translated Anthropic response:", anthropicResponse)
  return jsonWithForwardedHeaders(anthropicResponse, context.sourceHeaders)
}

export const handleWithResponsesApi = async (
  c: Context,
  anthropicPayload: AnthropicMessagesPayload,
  options: ResponsesFlowOptions,
) => {
  const {
    logger,
    selectedModel,
    forwardStructuredOutput,
    transport: plannedTransport,
    ...requestOptions
  } = options
  assertStructuredOutputSupport(
    anthropicPayload,
    selectedModel,
    forwardStructuredOutput,
  )

  const responsesPayload = translateAnthropicMessagesToResponsesPayload(
    anthropicPayload,
    { forwardStructuredOutput },
  )

  const shouldCompactInput = applyResponsesApiContextManagement(
    responsesPayload,
    selectedModel?.capabilities.limits.max_prompt_tokens,
    {
      source: "messages",
    },
  )

  if (shouldCompactInput) {
    compactInputByLatestCompaction(responsesPayload)
  }

  debugJson(logger, "Translated Responses payload:", responsesPayload)

  const { vision, initiator } = getResponsesRequestOptions(responsesPayload)
  const transport =
    plannedTransport
    ?? getResponsesTransportForModel(selectedModel, {
      compactType: requestOptions.compactType,
    })
    ?? "http"
  const recordUsage = createCopilotUsageRecorder({
    endpoint: options.usageEndpoint ?? "responses",
    fallbackSessionId: requestOptions.sessionId,
    model: responsesPayload.model,
  })
  const drainAbort = new AbortController()
  const clientSignal = c.req?.raw?.signal
  const upstreamSignal =
    clientSignal ?
      AbortSignal.any([clientSignal, drainAbort.signal])
    : drainAbort.signal
  const response = await messagesApiFlowDependencies.createResponses(
    responsesPayload,
    {
      vision,
      initiator,
      clientSignal: upstreamSignal,
      transport,
      reasoningReplayIdentity: getReasoningReplayIdentity(
        c.req.raw.headers,
        responsesPayload.prompt_cache_key,
      ),
      ...requestOptions,
    },
  )
  const sourceHeaders = getAttachedResponseHeaders(response)

  if (responsesPayload.stream && isResponsesStream(response)) {
    const prepared =
      transport === "websocket" ?
        await peekResponsesStreamForFailover(response)
      : { stream: response }
    if ("error" in prepared) {
      const { message, statusCode, headers } = prepared.error
      throw new HTTPError(
        message,
        Response.json(buildErrorEvent(message), {
          status: statusCode,
          headers,
        }),
      )
    }
    return streamMessagesViaResponses(c, {
      response,
      stream: prepared.stream,
      sourceHeaders,
      logger,
      anthropicPayload,
      responsesModel: responsesPayload.model,
      recordUsage,
      drainAbort,
    })
  }

  return handleNonStreamingResponsesResult(
    { logger, anthropicPayload, sourceHeaders, recordUsage },
    response as ResponsesResult,
  )
}

const mergeNativeMessagesUsage = (
  session: NativeMessagesStreamSession,
  parsedEvent: AnthropicStreamEventData | null,
): void => {
  if (parsedEvent?.type === "message_start") {
    session.usage = mergeAnthropicUsage(session.usage, {
      ...normalizeAnthropicUsage(parsedEvent.message.usage),
      ...normalizeCopilotUsage(parsedEvent.message.copilot_usage),
    })
    if (parsedEvent.message.copilot_usage) {
      session.copilotUsage = mergeCopilotUsage(
        session.copilotUsage ?? {},
        parsedEvent.message.copilot_usage,
      )
    }
  } else if (parsedEvent?.type === "message_delta") {
    session.usage = mergeAnthropicUsage(session.usage, {
      ...normalizeAnthropicUsage(parsedEvent.usage),
      ...normalizeCopilotUsage(parsedEvent.copilot_usage),
    })
    if (parsedEvent.copilot_usage) {
      session.copilotUsage = mergeCopilotUsage(
        session.copilotUsage ?? {},
        parsedEvent.copilot_usage,
      )
    }
  }
}

const processNativeMessagesEvent = async (
  session: NativeMessagesStreamSession,
  event: CopilotMessagesStreamEvent,
): Promise<void> => {
  const eventName = event.event
  const data = event.data ?? ""
  session.chunks += 1
  writeStreamLog({ model: session.model, chunks: session.chunks, done: false })
  debugLazy(session.logger, () => ["Messages raw stream event:", data])
  const parsedEvent = parseAnthropicStreamEvent(data)
  recordAnthropicFirstToken(parsedEvent)
  mergeNativeMessagesUsage(session, parsedEvent)
  if (parsedEvent?.type === "message_stop" || eventName === "message_stop") {
    session.messageStopSeen = true
  }
  if (parsedEvent?.type === "error" || eventName === "error") {
    session.errorSeen = true
  }
  await writeSSEIfConnected(
    session.stream,
    { event: eventName, data },
    parsedEvent?.type,
  )
}

const finalizeNativeMessagesStream = async (
  session: NativeMessagesStreamSession,
): Promise<void> => {
  try {
    session.recordUsage(session.usage, session.copilotUsage)
    finishMessagesStreamLog({
      response: session.response,
      model: session.model,
      chunks: session.chunks,
      completed:
        session.messageStopSeen
        && !session.errorSeen
        && !session.streamInterrupted
        && !session.stream.aborted
        && !session.clientSignal?.aborted,
    })
  } finally {
    if (!session.stream.closed) {
      await session.stream.close()
    }
  }
}

const streamNativeMessages = (
  c: Context,
  options: StreamNativeMessagesOptions,
) => {
  options.logger.debug("Streaming response from Copilot (Messages API)")
  applyForwardableResponseHeaders(c, options.sourceHeaders)
  const clientSignal = c.req?.raw?.signal
  return streamSSE(c, async (stream) => {
    const session: NativeMessagesStreamSession = {
      stream,
      logger: options.logger,
      model: options.model,
      response: options.response,
      clientSignal,
      recordUsage: options.recordUsage,
      usage: {},
      copilotUsage: null,
      chunks: 0,
      messageStopSeen: false,
      errorSeen: false,
      streamInterrupted: false,
    }

    try {
      try {
        for await (const event of options.response) {
          if (event.data === "[DONE]") {
            break
          }
          if (!event.data) {
            continue
          }
          await processNativeMessagesEvent(session, event)
        }
      } catch (error) {
        session.streamInterrupted = true
        session.logger.warn("Messages stream interrupted:", error)
      }

      if (!session.messageStopSeen && !session.errorSeen) {
        session.logger.warn(
          "Messages stream ended without completion; sending error event",
        )
        const errorEvent = translateErrorToAnthropicErrorEvent()
        await writeSSEIfConnected(stream, {
          event: errorEvent.type,
          data: JSON.stringify(errorEvent),
        })
      }
    } finally {
      await finalizeNativeMessagesStream(session)
    }
  })
}

export const handleWithMessagesApi = async (
  c: Context,
  anthropicPayload: AnthropicMessagesPayload,
  options: MessagesFlowOptions,
) => {
  const {
    logger,
    anthropicBetaHeader,
    subagentMarker,
    selectedModel,
    requestId,
    sessionId,
    compactType,
    forwardStructuredOutput,
  } = options

  assertStructuredOutputSupport(
    anthropicPayload,
    selectedModel,
    forwardStructuredOutput,
  )
  prepareMessagesApiPayload(
    anthropicPayload,
    selectedModel,
    hasThinkingDisplayUpdatesBeta(anthropicBetaHeader),
  )
  const recordUsage = createCopilotUsageRecorder({
    endpoint: options.usageEndpoint ?? "messages",
    fallbackSessionId: sessionId,
    model: anthropicPayload.model,
  })

  debugJson(
    logger,
    "Translated Messages payload:",
    withoutMessagesSafeguards(anthropicPayload),
  )

  const response = await messagesApiFlowDependencies.createMessages(
    anthropicPayload,
    anthropicBetaHeader,
    {
      anthropicVersionHeader: c.req?.header("anthropic-version"),
      clientSignal: c.req?.raw?.signal,
      subagentMarker,
      requestId,
      sessionId,
      compactType,
    },
  )
  const sourceHeaders = getAttachedResponseHeaders(response)

  if (isAsyncIterable(response)) {
    return streamNativeMessages(c, {
      response,
      sourceHeaders,
      logger,
      model: anthropicPayload.model,
      recordUsage,
    })
  }

  debugJson(logger, "Non-streaming Messages result:", response)
  recordUsage(
    {
      ...normalizeAnthropicUsage(response.usage),
      ...normalizeCopilotUsage(response.copilot_usage),
    },
    response.copilot_usage,
  )
  return jsonWithForwardedHeaders(response, sourceHeaders)
}

const createCopilotUsageRecorder = (options: {
  endpoint: TokenUsageEndpoint
  fallbackSessionId?: string
  model: string
}): UsageRecorder =>
  createCopilotTokenUsageRecorder({
    endpoint: options.endpoint,
    fallbackSessionId: options.fallbackSessionId,
    model: options.model,
  })

const normalizeCopilotUsage = (
  copilotUsage: CopilotUsage | null | undefined,
): UsageTokens => ({
  total_nano_aiu: normalizeOptionalToken(copilotUsage?.total_nano_aiu),
})

const parseAnthropicStreamEvent = (
  data: string,
): AnthropicStreamEventData | null => {
  try {
    return JSON.parse(data) as AnthropicStreamEventData
  } catch {
    return null
  }
}
