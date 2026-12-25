import type { Context } from "hono"
import { streamSSE } from "hono/streaming"
import { writeSSEIfConnected } from "~/lib/http/sse"
import {
  applyForwardableResponseHeaders,
  jsonWithForwardedHeaders,
} from "~/lib/response-headers"
import type { ResponsesExecution } from "~/services/execution/responses/native"
import { handleResponsesViaChatCompletions } from "./chat-handler"
import { shouldUseChatFallback } from "../../services/execution/responses/local-behavior"
import { handleResponsesViaMessages } from "./messages-handler"

export function bindResponsesExecution(c: Context): ResponsesExecution {
  return {
    headers: c.req.raw.headers,
    signal: c.req.raw.signal,
    json: (body, status, sourceHeaders) => {
      const response = jsonWithForwardedHeaders(body, sourceHeaders, {
        status,
        overrides: { "x-trace-id": c.res.headers.get("x-trace-id") },
      })
      for (const [name, value] of c.res.headers) {
        if (!response.headers.has(name)) response.headers.set(name, value)
      }
      return response
    },
    forwardHeaders: (sourceHeaders) =>
      applyForwardableResponseHeaders(c, sourceHeaders, {
        "x-trace-id": c.res.headers.get("x-trace-id"),
      }),
    chatFallback: (options) =>
      shouldUseChatFallback({
        ...options,
        userAgent: c.req.header("user-agent"),
      }),
    viaChat: (options) => handleResponsesViaChatCompletions(c, options),
    viaMessages: (options) => handleResponsesViaMessages(c, options),
    stream: (produce, abort) =>
      streamSSE(c, async (stream) => {
        if (abort) stream.onAbort(() => abort.abort())
        try {
          await produce((message, type) =>
            writeSSEIfConnected(stream, message, type),
          )
        } finally {
          if (!stream.closed) await stream.close()
        }
      }),
  }
}
