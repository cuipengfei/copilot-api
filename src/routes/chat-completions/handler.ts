import consola from "consola"
import type { Context } from "hono"

import type { ServerSentEventMessage } from "fetch-event-stream"
import {
  streamSSE,
  type SSEMessage,
  type SSEStreamingApi,
} from "hono/streaming"

import {
  getChatCompletionFailure,
  guardChatCompletionsStream,
  serializeChatCompletionFailureLog,
} from "~/lib/http/chat-completions-stream"
import { requestContext } from "~/lib/http/request-context"
import { resolveMappedModel } from "~/lib/config"
import { recordChatCompletionFirstToken } from "~/lib/http/first-token"
import {
  colorizeModel,
  createHandlerLogger,
  debugJson,
  getAttachedPremiumInfo,
  shouldUseColor,
  writeStreamLog,
} from "~/lib/logger"
import { findEndpointModel } from "~/lib/catalog/models"
import { writeSSEIfConnected } from "~/lib/http/sse"
import { setPluginRequestModel } from "~/lib/http/request-events"
import { resolveConfiguredProviderModelAlias } from "~/lib/providers/provider-resolver"
import {
  copilotUsageToTokens,
  createCopilotTokenUsageRecorder,
  mergeCopilotUsage,
  normalizeOpenAIUsage,
  type CopilotUsageTokens,
  type UsageTokens,
} from "~/lib/token-usage"
import {
  applyForwardableResponseHeaders,
  getAttachedResponseHeaders,
  jsonWithForwardedHeaders,
} from "~/lib/response-headers"
import {
  generateRequestIdFromPayload,
  getUUID,
  isAsyncIterable,
  isNullish,
} from "~/lib/utils"
import { handleProviderChatCompletionsForProvider } from "~/routes/provider/chat-completions/handler"
import type {
  ChatCompletionChunk,
  ChatCompletionErrorResponse,
  ChatCompletionResponse,
  ChatCompletionsPayload,
} from "~/lib/types/chat-completions"
import {
  createChatCompletions,
  resolveChatCompletionsReasoningEffort,
} from "~/services/copilot/create-chat-completions"

const logger = createHandlerLogger("chat-completions-handler")

export const chatCompletionsHandlerDependencies = {
  createChatCompletions,
}

type GuardedChatStreamEvent =
  ReturnType<typeof guardChatCompletionsStream> extends (
    AsyncGenerator<infer Event>
  ) ?
    Event
  : never

type UsageRecorder = (
  usage: UsageTokens,
  copilotUsage?: CopilotUsageTokens | null,
) => void

interface ChatCompletionLogContext {
  model: string
  requestId: string
  gatewayRequestId: string | undefined
  upstreamRequestId: string | null | undefined
  port: number | undefined
}

interface NonStreamingCompletionContext {
  logContext: ChatCompletionLogContext
  sourceHeaders: Headers | null
  clientAborted: boolean
  recordUsage: UsageRecorder
}

interface StreamChatCompletionsOptions {
  response: AsyncIterable<ServerSentEventMessage>
  sourceHeaders: Headers | null
  logContext: ChatCompletionLogContext
  drainAbort: AbortController
  recordUsage: UsageRecorder
}

interface ChatStreamSession {
  stream: SSEStreamingApi
  clientSignal: AbortSignal
  response: AsyncIterable<ServerSentEventMessage>
  logContext: ChatCompletionLogContext
  recordUsage: UsageRecorder
  usage: UsageTokens
  copilotUsage: CopilotUsageTokens
  responseId: string | undefined
  chunkCount: number
  completed: boolean
  sawTerminal: boolean
  streamErrored: boolean
  failureDrainTimedOut: boolean
}

const normalizeGptMaxTokens = (payload: ChatCompletionsPayload): void => {
  if (!payload.model.includes("gpt")) {
    return
  }
  if (isNullish(payload.max_completion_tokens)) {
    payload.max_completion_tokens = payload.max_tokens
  }
  delete payload.max_tokens
}

const prepareChatCompletionsPayload = (
  inputPayload: ChatCompletionsPayload,
): ChatCompletionsPayload => {
  const selectedModel = findEndpointModel(inputPayload.model)
  let payload = inputPayload
  payload.model = selectedModel?.id ?? payload.model

  if (
    isNullish(payload.max_tokens)
    && isNullish(payload.max_completion_tokens)
  ) {
    payload = {
      ...payload,
      max_tokens: selectedModel?.capabilities?.limits?.max_output_tokens,
    }
    debugJson(logger, "Set max_tokens to:", payload.max_tokens)
  }

  normalizeGptMaxTokens(payload)
  return payload
}

const buildChatCompletionLogContext = ({
  model,
  requestId,
  sourceHeaders,
}: {
  model: string
  requestId: string
  sourceHeaders: Headers | null
}): ChatCompletionLogContext => {
  const requestInfo = requestContext.getStore()
  return {
    model,
    requestId,
    gatewayRequestId: requestInfo?.requestTiming?.id,
    upstreamRequestId:
      sourceHeaders?.get("x-github-request-id")
      ?? sourceHeaders?.get("x-request-id"),
    port: requestInfo?.port,
  }
}

const logIncomingChatRequest = (payload: ChatCompletionsPayload): void => {
  const modelLabel =
    shouldUseColor() ? colorizeModel(payload.model) : payload.model
  const effort = resolveChatCompletionsReasoningEffort(payload)
  const effortSource =
    payload.reasoning_effort !== undefined ? "request" : "config"
  consola.info(
    `IN ${modelLabel} [effort=${effort ?? "unsupported"} (${effortSource})]`,
  )
}

const handleNonStreamingCompletion = (
  context: NonStreamingCompletionContext,
  response: ChatCompletionResponse | ChatCompletionErrorResponse,
): Response => {
  context.recordUsage(
    normalizeOpenAIUsage(response.usage),
    response.copilot_usage ?? null,
  )
  const failure = getChatCompletionFailure(response)
  if (failure) {
    logger.error(
      "Chat completion failed",
      serializeChatCompletionFailureLog({
        ...failure,
        ...context.logContext,
        responseId: response.id,
        pid: process.pid,
        clientAborted: context.clientAborted,
        usage: response.usage,
        copilotUsage: response.copilot_usage,
      }),
    )
    return jsonWithForwardedHeaders({ error: failure }, context.sourceHeaders, {
      status: 502,
    })
  }
  debugJson(logger, "Non-streaming response:", response)
  const premium = getAttachedPremiumInfo(response)
  writeStreamLog(
    { model: context.logContext.model, chunks: 0, done: true, premium },
    true,
  )
  return jsonWithForwardedHeaders(response, context.sourceHeaders)
}

const isTerminalChatEvent = (
  chunk: ServerSentEventMessage,
  parsedChunk: ChatCompletionChunk | null,
): boolean => {
  if (chunk.data?.trim() === "[DONE]") {
    return true
  }
  return (parsedChunk?.choices ?? []).some(
    (choice) => typeof choice.finish_reason === "string",
  )
}

const recordChatChunkUsage = (
  session: ChatStreamSession,
  parsedChunk: ChatCompletionChunk | null,
): void => {
  if (parsedChunk?.usage) {
    session.usage = normalizeOpenAIUsage(parsedChunk.usage)
  }
  if (parsedChunk?.copilot_usage) {
    session.copilotUsage = mergeCopilotUsage(
      session.copilotUsage,
      copilotUsageToTokens(parsedChunk.copilot_usage),
    )
  }
}

const processChatStreamEvent = async (
  session: ChatStreamSession,
  guarded: GuardedChatStreamEvent,
): Promise<void> => {
  const {
    message: chunk,
    completion: parsedChunk,
    failure,
    upstreamError,
  } = guarded
  if (typeof parsedChunk?.id === "string") {
    session.responseId = parsedChunk.id
  }
  if (failure) {
    logger.error(
      "Chat completion failed",
      serializeChatCompletionFailureLog({
        ...failure,
        ...session.logContext,
        responseId: session.responseId,
        pid: process.pid,
        clientAborted: session.stream.aborted || session.clientSignal.aborted,
        failureDrainTimedOut: session.failureDrainTimedOut,
        usage: session.usage,
        copilotUsage: session.copilotUsage,
        upstreamEvent: upstreamError,
      }),
    )
  } else {
    debugJson(logger, "Streaming chunk:", chunk)
  }
  if (isTerminalChatEvent(chunk, parsedChunk)) {
    session.sawTerminal = true
  }
  if (chunk.event === "error") {
    session.streamErrored = true
  }
  if (parsedChunk) {
    session.chunkCount++
    writeStreamLog({
      model: session.logContext.model,
      chunks: session.chunkCount,
      done: false,
    })
  }
  recordChatCompletionFirstToken(parsedChunk)
  recordChatChunkUsage(session, parsedChunk)
  await writeSSEIfConnected(session.stream, chunk as SSEMessage)
}

const finalizeChatStream = async (
  session: ChatStreamSession,
): Promise<void> => {
  try {
    session.recordUsage(session.usage, session.copilotUsage)
    const clientAborted = session.stream.aborted || session.clientSignal.aborted
    if (session.completed && !clientAborted) {
      const premium = getAttachedPremiumInfo(session.response)
      writeStreamLog(
        {
          model: session.logContext.model,
          chunks: session.chunkCount,
          done: true,
          premium,
        },
        true,
      )
    } else if (session.chunkCount > 0) {
      writeStreamLog(
        {
          model: session.logContext.model,
          chunks: session.chunkCount,
          done: false,
        },
        true,
      )
    }
  } finally {
    if (!session.stream.closed) {
      await session.stream.close()
    }
  }
}

const streamChatCompletions = (
  c: Context,
  options: StreamChatCompletionsOptions,
) => {
  logger.debug("Streaming response")
  applyForwardableResponseHeaders(c, options.sourceHeaders)
  const clientSignal = c.req.raw.signal
  return streamSSE(c, async (stream) => {
    const session: ChatStreamSession = {
      stream,
      clientSignal,
      response: options.response,
      logContext: options.logContext,
      recordUsage: options.recordUsage,
      usage: {},
      copilotUsage: {},
      responseId: undefined,
      chunkCount: 0,
      completed: false,
      sawTerminal: false,
      streamErrored: false,
      failureDrainTimedOut: false,
    }
    try {
      for await (const guarded of guardChatCompletionsStream(options.response, {
        onFailureDrainTimeout: () => {
          session.failureDrainTimedOut = true
          options.drainAbort.abort(
            new Error("Failed stream usage drain deadline exceeded"),
          )
        },
      })) {
        await processChatStreamEvent(session, guarded)
      }
      session.completed = session.sawTerminal && !session.streamErrored
    } finally {
      await finalizeChatStream(session)
    }
  })
}

export async function handleCompletion(c: Context) {
  let payload = await c.req.json<ChatCompletionsPayload>()
  setPluginRequestModel(payload.model)
  const requestedModel = payload.model
  payload.model = resolveMappedModel(payload.model)
  if (payload.model !== requestedModel) {
    consola.debug(
      `Resolved model mapping: ${requestedModel} -> ${payload.model}`,
    )
  }

  const providerModelAlias = await resolveConfiguredProviderModelAlias(
    payload.model,
  )
  if (providerModelAlias) {
    payload.model = providerModelAlias.model
    return await handleProviderChatCompletionsForProvider(c, {
      payload,
      provider: providerModelAlias.provider,
    })
  }

  payload = prepareChatCompletionsPayload(payload)

  // not support subagent marker for now , set sessionId = getUUID(requestId)
  const requestId = generateRequestIdFromPayload(payload)
  logger.debug("Generated request ID:", requestId)

  const sessionId = getUUID(requestId)
  logger.debug("Extracted session ID:", sessionId)
  const recordUsage = createCopilotTokenUsageRecorder({
    endpoint: "chat_completions",
    fallbackSessionId: sessionId,
    model: payload.model,
  })

  logIncomingChatRequest(payload)

  const drainAbort = new AbortController()
  const upstreamSignal = AbortSignal.any([c.req.raw.signal, drainAbort.signal])

  const response =
    await chatCompletionsHandlerDependencies.createChatCompletions(payload, {
      clientSignal: upstreamSignal,
      requestId,
      sessionId,
    })
  const sourceHeaders = getAttachedResponseHeaders(response)
  const logContext = buildChatCompletionLogContext({
    model: payload.model,
    requestId,
    sourceHeaders,
  })

  if (!isAsyncIterable(response)) {
    return handleNonStreamingCompletion(
      {
        logContext,
        sourceHeaders,
        clientAborted: c.req.raw.signal.aborted,
        recordUsage,
      },
      response,
    )
  }

  return streamChatCompletions(c, {
    response,
    sourceHeaders,
    logContext,
    drainAbort,
    recordUsage,
  })
}
