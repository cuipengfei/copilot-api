import type { ServerSentEventMessage } from "fetch-event-stream"
import type { Context } from "hono"
import { streamSSE, type SSEStreamingApi } from "hono/streaming"

import {
  getChatCompletionFailure,
  guardChatCompletionsStream,
} from "~/lib/http/chat-completions-stream"
import { COMPACT_REQUEST } from "@copilot-api/runtime/http/compact"
import { createHandlerLogger, writeStreamLog } from "~/lib/logger"
import {
  applyForwardableResponseHeaders,
  getAttachedResponseHeaders,
  jsonWithForwardedHeaders,
} from "~/lib/response-headers"
import { writeSSEIfConnected } from "~/lib/http/sse"
import type { SubagentMarker } from "@copilot-api/runtime/http/subagent"
import {
  copilotUsageToTokens,
  createCopilotTokenUsageRecorder,
  mergeCopilotUsage,
  normalizeOpenAIUsage,
  type CopilotUsageTokens,
  type UsageTokens,
} from "~/lib/token-usage"
import type {
  ChatCompletionErrorResponse,
  ChatCompletionResponse,
} from "~/lib/types/chat-completions"
import type {
  ResponseErrorEvent,
  ResponseStreamEvent,
  ResponsesPayload,
} from "~/lib/types/responses"
import { hasTerminalCompactionTrigger, isAsyncIterable } from "~/lib/utils"
import {
  CopilotChatCompletionsContextLengthError,
  createChatCompletions,
} from "~/services/copilot/create-chat-completions"

import { logResponsesCompletion } from "../../services/execution/responses/local-behavior"
import {
  createChatCompletionToResponsesStreamState,
  flushChatCompletionToResponsesStreamEvents,
  translateChatCompletionChunkToResponsesStreamEvents,
  translateChatCompletionToResponsesResult,
  translateResponsesToChatCompletions,
  type ChatCompletionToResponsesStreamState,
} from "./responses-from-chat"
import { createResponsesStreamTerminalTracker } from "~/services/execution/responses/stream-failure"
import { compactInputByLatestCompaction } from "~/services/execution/responses/utils"

const logger = createHandlerLogger("responses-chat-handler")

export const responsesChatDependencies = {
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

interface NonStreamingChatFallbackOptions {
  payloadModel: string
  streamRequested: boolean
  chatResponse: ChatCompletionResponse | ChatCompletionErrorResponse
  upstreamHeaders: Headers | null
  recordUsage: UsageRecorder
}

interface StreamResponsesViaChatOptions {
  model: string
  chatResponse: AsyncIterable<ServerSentEventMessage>
  clientSignal: AbortSignal | undefined
  drainAbort: AbortController
  recordUsage: UsageRecorder
}

interface ResponsesChatStreamSession {
  stream: SSEStreamingApi
  state: ChatCompletionToResponsesStreamState
  model: string
  chatResponse: AsyncIterable<ServerSentEventMessage>
  clientSignal: AbortSignal | undefined
  recordUsage: UsageRecorder
  chunkCount: number
  terminalEventType: ResponseStreamEvent["type"] | undefined
  streamErrored: boolean
  failureDrainTimedOut: boolean
  usage: UsageTokens
  copilotUsage: CopilotUsageTokens
}

const TERMINAL_RESPONSES_EVENT_TYPES = new Set<ResponseStreamEvent["type"]>([
  "response.completed",
  "response.incomplete",
  "response.failed",
])

const isChatCompletionResponse = (
  value: unknown,
): value is ChatCompletionResponse => {
  return (
    typeof value === "object"
    && value !== null
    && "object" in value
    && value.object === "chat.completion"
  )
}

const handleNonStreamingChatFallback = (
  c: Context,
  options: NonStreamingChatFallbackOptions,
): Response => {
  const { chatResponse } = options
  const failure = getChatCompletionFailure(chatResponse)
  if (failure) {
    logger.error("Chat completion failed", {
      type: failure.type,
      code: failure.code,
      message: failure.message,
    })
  }
  if (
    !failure
    && (options.streamRequested || !isChatCompletionResponse(chatResponse))
  ) {
    return c.json(
      {
        error: {
          message: "Chat Completions fallback did not return a completion",
          type: "invalid_request_error",
        },
      },
      502,
    )
  }
  options.recordUsage(
    normalizeOpenAIUsage(chatResponse.usage),
    copilotUsageToTokens(chatResponse.copilot_usage),
  )
  const result = translateChatCompletionToResponsesResult(chatResponse)
  result.model ||= options.payloadModel
  return jsonWithForwardedHeaders(result, options.upstreamHeaders, {
    status: failure ? 502 : 200,
  })
}

const emitResponsesStreamEvents = async (
  session: ResponsesChatStreamSession,
  events: ReadonlyArray<ResponseStreamEvent>,
): Promise<void> => {
  for (const event of events) {
    if (TERMINAL_RESPONSES_EVENT_TYPES.has(event.type)) {
      session.terminalEventType = event.type
    }
    await writeSSEIfConnected(session.stream, {
      event: event.type,
      data: JSON.stringify(event),
    })
  }
}

const processResponsesChatStreamEvent = async (
  session: ResponsesChatStreamSession,
  guarded: GuardedChatStreamEvent,
): Promise<void> => {
  if (guarded.failure) {
    session.state.failure ??= guarded.failure
    logger.error("Chat completion failed", {
      type: guarded.failure.type,
      code: guarded.failure.code,
      message: guarded.failure.message,
      failureDrainTimedOut: session.failureDrainTimedOut,
    })
    return
  }
  const chunk = guarded.completion
  if (!chunk) return
  session.chunkCount++
  writeStreamLog({
    model: session.model,
    chunks: session.chunkCount,
    done: false,
  })
  if (chunk.usage) {
    session.usage = normalizeOpenAIUsage(chunk.usage)
  }
  if (chunk.copilot_usage) {
    session.copilotUsage = mergeCopilotUsage(
      session.copilotUsage,
      copilotUsageToTokens(chunk.copilot_usage),
    )
  }
  await emitResponsesStreamEvents(
    session,
    translateChatCompletionChunkToResponsesStreamEvents(chunk, session.state),
  )
}

const handleResponsesChatStreamError = async (
  session: ResponsesChatStreamSession,
  error: unknown,
): Promise<void> => {
  session.streamErrored = true
  if (session.state.terminalEmitted) return
  session.state.failure ??=
    getChatCompletionFailure(
      { error: error instanceof Error ? error.message : error },
      "error",
    ) ?? undefined
  await emitResponsesStreamEvents(
    session,
    flushChatCompletionToResponsesStreamEvents(session.state),
  )
}

const finalizeResponsesChatStream = async (
  session: ResponsesChatStreamSession,
): Promise<void> => {
  try {
    session.recordUsage(session.usage, session.copilotUsage)
    if (
      !session.streamErrored
      && session.terminalEventType === "response.completed"
      && !session.stream.aborted
      && !session.clientSignal?.aborted
    ) {
      logResponsesCompletion({
        model: session.model,
        response: session.chatResponse,
        chunks: session.chunkCount,
      })
    } else if (session.chunkCount > 0) {
      writeStreamLog(
        { model: session.model, chunks: session.chunkCount, done: false },
        true,
      )
    }
  } finally {
    if (!session.stream.closed) await session.stream.close()
  }
}

const streamResponsesViaChat = (
  c: Context,
  options: StreamResponsesViaChatOptions,
): Response =>
  streamSSE(c, async (stream) => {
    const session: ResponsesChatStreamSession = {
      stream,
      state: createChatCompletionToResponsesStreamState(),
      model: options.model,
      chatResponse: options.chatResponse,
      clientSignal: options.clientSignal,
      recordUsage: options.recordUsage,
      chunkCount: 0,
      terminalEventType: undefined,
      streamErrored: false,
      failureDrainTimedOut: false,
      usage: {},
      copilotUsage: {},
    }

    try {
      for await (const guarded of guardChatCompletionsStream(
        options.chatResponse,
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
        await processResponsesChatStreamEvent(session, guarded)
      }

      await emitResponsesStreamEvents(
        session,
        flushChatCompletionToResponsesStreamEvents(session.state),
      )
    } catch (error) {
      await handleResponsesChatStreamError(session, error)
    } finally {
      await finalizeResponsesChatStream(session)
    }
  })

export async function handleResponsesViaChatCompletions(
  c: Context,
  options: {
    payload: ResponsesPayload
    clientSignal?: AbortSignal
    subagentMarker?: SubagentMarker | null
    requestId?: string
    sessionId?: string
  },
): Promise<Response> {
  const isCompactionRequest = hasTerminalCompactionTrigger(options.payload)
  compactInputByLatestCompaction(options.payload)
  const chatPayload = translateResponsesToChatCompletions(options.payload)
  const drainAbort = new AbortController()
  const upstreamSignal =
    options.clientSignal ?
      AbortSignal.any([options.clientSignal, drainAbort.signal])
    : drainAbort.signal
  let chatResponse: Awaited<
    ReturnType<typeof responsesChatDependencies.createChatCompletions>
  >
  try {
    chatResponse = await responsesChatDependencies.createChatCompletions(
      chatPayload,
      {
        clientSignal: upstreamSignal,
        requestId: options.requestId,
        sessionId: options.sessionId,
        subagentMarker: options.subagentMarker,
        compactType: isCompactionRequest ? COMPACT_REQUEST : undefined,
        applyResponsesBodyLimit: true,
      },
    )
  } catch (error) {
    if (error instanceof CopilotChatCompletionsContextLengthError) {
      logger.warn(
        `Rejected Copilot Chat Completions request locally (context_length_exceeded): ${error.message}`,
      )
      const code = "context_length_exceeded"
      if (!options.payload.stream) {
        return c.json(
          {
            error: {
              code,
              message: error.message,
              param: "input",
              type: "invalid_request_error",
            },
          },
          400,
        )
      }
      const event: ResponseErrorEvent = {
        code,
        message: error.message,
        param: null,
        sequence_number: 0,
        type: "error",
      }
      const tracker = createResponsesStreamTerminalTracker(
        options.payload.model,
      )
      tracker.observe(event)
      const failure = tracker.finalize()
      return streamSSE(c, async (stream) => {
        try {
          await writeSSEIfConnected(stream, {
            event: event.type,
            data: JSON.stringify(event),
          })
          if (failure) {
            await writeSSEIfConnected(stream, failure.sse)
          }
        } finally {
          if (!stream.closed) await stream.close()
        }
      })
    }
    throw error
  }
  const recordUsage = createCopilotTokenUsageRecorder({
    endpoint: "responses",
    fallbackSessionId: options.sessionId,
    model: options.payload.model,
  })
  const upstreamHeaders = getAttachedResponseHeaders(chatResponse)
  applyForwardableResponseHeaders(c, upstreamHeaders)

  if (!isAsyncIterable<ServerSentEventMessage>(chatResponse)) {
    return handleNonStreamingChatFallback(c, {
      payloadModel: options.payload.model,
      streamRequested: Boolean(options.payload.stream),
      chatResponse,
      upstreamHeaders,
      recordUsage,
    })
  }

  if (!options.payload.stream) {
    return c.json(
      {
        error: {
          message: "Chat Completions fallback returned a stream",
          type: "invalid_request_error",
        },
      },
      502,
    )
  }

  return streamResponsesViaChat(c, {
    model: options.payload.model,
    chatResponse,
    clientSignal: options.clientSignal,
    drainAbort,
    recordUsage,
  })
}
