import { Hono } from "hono"

import { forwardError } from "~/lib/http/error"

const encoder = new TextEncoder()

export const PARTIAL_ERROR_BODY_MARKER = "partial-upstream-error-body"
const PARTIAL_ERROR_BODY = `{"error":{"message":"${PARTIAL_ERROR_BODY_MARKER}`

export const createAbortError = (message = "Stopped"): Error => {
  const error = new Error(message)
  error.name = "AbortError"
  return error
}

export const forwardErrorRequest = (error: unknown, signal?: AbortSignal) => {
  const app = new Hono()
  app.get("/", (c) => forwardError(c, error))
  return app.request("/", { signal })
}

export const catchError = async (
  promise: Promise<unknown>,
): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error("expected promise to reject")
}

export const createUnreadBodyResponse = ({
  status,
  headers,
  body,
}: {
  status: number
  headers?: Record<string, string>
  body: string
}) => {
  let pullCount = 0
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pullCount += 1
        if (body.length > 0) {
          controller.enqueue(encoder.encode(body))
        }
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
  return {
    response: new Response(stream, { status, headers }),
    getPullCount: () => pullCount,
  }
}

export const createFailingBodyResponse = ({
  status,
  headers,
  error,
}: {
  status: number
  headers?: Record<string, string>
  error: Error
}) => {
  let pullCount = 0
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pullCount += 1
        if (pullCount === 1) {
          controller.enqueue(encoder.encode(PARTIAL_ERROR_BODY))
          return
        }
        controller.error(error)
      },
    },
    { highWaterMark: 0 },
  )
  return {
    response: new Response(stream, { status, headers }),
    getPullCount: () => pullCount,
  }
}
