import { events } from "fetch-event-stream"
import type { Context } from "hono"
import { streamSSE, type SSEStreamingApi } from "hono/streaming"

import { COMPACT_REQUEST } from "@copilot-api/runtime/http/compact"
import { createHandlerLogger, debugJson } from "~/lib/logger"
import {
  applyForwardableResponseHeaders,
  getAttachedResponseHeaders,
} from "~/lib/response-headers"
import { writeSSEIfConnected } from "~/lib/http/sse"
import type { SubagentMarker } from "@copilot-api/runtime/http/subagent"
import type { AnthropicResponse } from "~/lib/types/anthropic"
import type {
  ResponseErrorEvent,
  ResponsesPayload,
  ResponseStreamEvent,
} from "~/lib/types/responses"
import type { RenderChatMessagesStream } from "~/services/execution/messages"
import { executeMessagesTarget } from "~/routes/messages/http-execution"
import { isCodexUserAgent } from "~/lib/cli/user-agent"
import { CopilotChatCompletionsContextLengthError } from "~/services/copilot/create-chat-completions"

import {
  createMessagesEventTranslator,
  responsesResultToStreamEvents,
  translateMessagesStream,
} from "~/protocols/messages-responses/messages-stream-to-responses"
import { translateResponsesToMessages } from "~/services/routing/translate-request"
import {
  ResponsesMessagesTranslationError,
  translateAnthropicToResponses,
  type MessagesResponseTranslationContext,
} from "~/protocols/messages-responses/messages-adapter"
import { createResponsesStreamTerminalTracker } from "~/services/execution/responses/stream-failure"

const logger = createHandlerLogger("responses-messages-handler")

export const responsesMessagesDependencies = {
  executeMessagesTarget,
}

export async function handleResponsesViaMessages(
  c: Context,
  options: {
    payload: ResponsesPayload
    publicModel: string
    targetModel: string
    subagentMarker?: SubagentMarker | null
    requestId?: string
    sessionId?: string
  },
): Promise<Response> {
  const gatewayTraceId = c.res.headers.get("x-trace-id")
  try {
    if (
      isCodexUserAgent(c.req.header("user-agent"))
      && options.targetModel.toLowerCase().includes("mimo-v2.6")
    ) {
      throw new ResponsesMessagesTranslationError(
        "MiMo v2.6 cannot return valid Codex custom tool responses. Please switch models.",
      )
    }

    const translation = translateResponsesToMessages(
      { ...options.payload, model: options.publicModel },
      {
        model: options.targetModel,
        publicModel: options.publicModel,
        toolCallTips: isCodexUserAgent(c.req.header("user-agent")),
      },
    )
    const context: MessagesResponseTranslationContext = translation

    debugJson(logger, "Translated Messages request:", {
      payload: translation.messagesPayload,
      publicModel: options.publicModel,
      targetModel: options.targetModel,
      userAgent: c.req.header("user-agent") ?? "",
    })

    let renderedChatStream = false
    const renderChatMessagesStream: RenderChatMessagesStream = (produce) => {
      renderedChatStream = true
      return streamTranslatedChatMessages(c, produce, context)
    }
    const messagesResponse =
      await responsesMessagesDependencies.executeMessagesTarget(
        c,
        translation.messagesPayload,
        {
          compactType: translation.compaction ? COMPACT_REQUEST : undefined,
          usageEndpoint: "responses",
          subagentMarker: options.subagentMarker,
          requestId: options.requestId,
          sessionId: options.sessionId,
          renderChatMessagesStream:
            translation.messagesPayload.stream ?
              renderChatMessagesStream
            : undefined,
        },
      )

    applyForwardableResponseHeaders(
      c,
      getAttachedResponseHeaders(messagesResponse) ?? messagesResponse.headers,
      { "x-trace-id": gatewayTraceId },
    )

    if (renderedChatStream || !messagesResponse.ok) {
      if (gatewayTraceId !== null) {
        messagesResponse.headers.set("x-trace-id", gatewayTraceId)
      } else {
        messagesResponse.headers.delete("x-trace-id")
      }
      return messagesResponse
    }

    const contentType = messagesResponse.headers.get("content-type") ?? ""
    if (contentType.includes("text/event-stream")) {
      if (!translation.messagesPayload.stream) {
        throw new ResponsesMessagesTranslationError(
          "Messages API returned a stream for a non-streaming Responses request",
          502,
        )
      }
      return streamTranslatedMessagesEvents(c, messagesResponse, context)
    }

    const body = await messagesResponse.json()
    if (!isAnthropicResponse(body)) {
      throw new ResponsesMessagesTranslationError(
        "Messages API returned an invalid response body",
        502,
      )
    }
    const result = translateAnthropicToResponses(body, context)
    debugJson(logger, "Translated Responses result:", result)

    if (!translation.messagesPayload.stream) {
      return c.json(result)
    }
    return streamSSE(c, async (stream) => {
      try {
        for (const event of responsesResultToStreamEvents(result)) {
          if (!(await writeTranslatedEvent(stream, event))) break
        }
      } finally {
        if (!stream.closed) await stream.close()
      }
    })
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
      const tracker = createResponsesStreamTerminalTracker(options.publicModel)
      tracker.observe(event)
      const failure = tracker.finalize()
      return streamSSE(c, async (stream) => {
        try {
          if ((await writeTranslatedEvent(stream, event)) && failure) {
            await writeSSEIfConnected(stream, failure.sse)
          }
        } finally {
          if (!stream.closed) await stream.close()
        }
      })
    }
    if (error instanceof ResponsesMessagesTranslationError) {
      return c.json(
        {
          error: {
            message: error.message,
            type: "invalid_request_error",
          },
        },
        error.status as 400 | 502,
      )
    }
    throw error
  }
}

function streamTranslatedMessagesEvents(
  c: Context,
  response: Response,
  context: MessagesResponseTranslationContext,
): Response {
  return streamSSE(c, async (stream) => {
    try {
      for await (const event of translateMessagesStream(
        events(response),
        context,
      )) {
        if (!(await writeTranslatedEvent(stream, event))) break
      }
    } finally {
      if (!stream.closed) await stream.close()
    }
  })
}

function streamTranslatedChatMessages(
  c: Context,
  produce: Parameters<RenderChatMessagesStream>[0],
  context: MessagesResponseTranslationContext,
): Response {
  const translator = createMessagesEventTranslator(context)
  return streamSSE(c, async (stream) => {
    const write = async (events: Iterable<ResponseStreamEvent>) => {
      for (const event of events) {
        if (!(await writeTranslatedEvent(stream, event))) return false
      }
      return true
    }
    try {
      await produce(async (event) => {
        if (stream.aborted || stream.closed) return
        try {
          if (!(await write(translator.translate(event)))) {
            if (!stream.closed) await stream.close()
            return
          }
        } catch (error) {
          try {
            if (!stream.aborted && !stream.closed) {
              await write(translator.fail(error))
            }
          } finally {
            if (!stream.closed) await stream.close()
          }
          return
        }
        // The client can finish while Chat Completions still drains late usage.
        if (translator.stopped && !stream.closed) await stream.close()
      })
      if (!stream.aborted && !stream.closed) await write(translator.finish())
    } finally {
      if (!stream.closed) await stream.close()
    }
  })
}

function writeTranslatedEvent(
  stream: SSEStreamingApi,
  event: ResponseStreamEvent,
): Promise<boolean> {
  debugJson(logger, "Translated Responses stream event:", event)
  return writeSSEIfConnected(stream, {
    event: event.type,
    data: JSON.stringify(event),
  })
}

function isAnthropicResponse(value: unknown): value is AnthropicResponse {
  return (
    typeof value === "object"
    && value !== null
    && "type" in value
    && value.type === "message"
    && "content" in value
    && Array.isArray(value.content)
  )
}
