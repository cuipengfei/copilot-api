import { ConfigEditorError } from "@copilot-api/core/config-editor-errors"
import {
  ConfigUnavailableError,
  usesSharedConfig,
} from "@copilot-api/runtime/config/shared-config-context"
import type { Context } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"

import consola from "consola"

import {
  HTTPError,
  UpstreamHeadersTimeoutError,
  UpstreamStreamInactivityTimeoutError,
} from "@copilot-api/runtime/http/http-error"

export {
  HTTPError,
  UpstreamHeadersTimeoutError,
  UpstreamStreamInactivityTimeoutError,
} from "@copilot-api/runtime/http/http-error"

export async function forwardError(
  c: Context,
  error: unknown,
): Promise<Response> {
  if (error instanceof ConfigUnavailableError)
    return c.json(
      { error: { type: "config_unavailable", message: error.message } },
      503,
    )
  if (
    usesSharedConfig()
    && error instanceof ConfigEditorError
    && error.code === "conflict"
  )
    return c.json(
      { error: { type: "config_conflict", message: error.message } },
      409,
    )
  // Undici wraps request-body stream errors in a fetch TypeError on Node.
  if (error instanceof TypeError && error.cause instanceof HTTPError) {
    error = error.cause
  }

  if (isUpstreamTimeoutError(error)) {
    consola.error("Error occurred:", error)
    return c.json(
      {
        error: {
          message: error.message,
          type: "upstream_timeout",
        },
      },
      504,
    )
  }

  if (c.req.raw.signal.aborted || isAbortError(error)) {
    return createClientClosedResponse()
  }

  consola.error("Error occurred:", error)

  if (error instanceof HTTPError) {
    return forwardHttpError(c, error)
  }

  return c.json(
    {
      error: {
        message: getErrorMessage(error),
        type: "error",
      },
    },
    500,
  )
}

const createClientClosedResponse = () =>
  new Response(null, {
    status: 499,
    statusText: "Client Closed Request",
  })

type HttpErrorBodyResult =
  { ok: true; text: string } | { ok: false; readError: unknown }

const applyForwardableErrorHeaders = (c: Context, response: Response): void => {
  for (const [name, value] of response.headers) {
    const lowerName = name.toLowerCase()
    if (
      lowerName === "retry-after"
      || lowerName === "x-request-id"
      || lowerName === "x-oai-request-id"
      || (response.status === 429 && lowerName.startsWith("x-"))
    ) {
      c.header(name, value)
    }
  }
}

const readHttpErrorBody = async (
  error: HTTPError,
): Promise<HttpErrorBodyResult> => {
  if (error.cause !== undefined) {
    return { ok: false, readError: error.cause }
  }
  try {
    return { ok: true, text: await error.response.text() }
  } catch (readError) {
    return { ok: false, readError }
  }
}

const forwardHttpErrorReadFailure = (
  c: Context,
  { status, readError }: { status: ContentfulStatusCode; readError: unknown },
): Response => {
  if (c.req.raw.signal.aborted || isAbortError(readError)) {
    return createClientClosedResponse()
  }

  if (isUpstreamTimeoutError(readError)) {
    consola.error("HTTP error body read timed out:", readError)
    return c.json(
      {
        error: {
          message: readError.message,
          type: "upstream_timeout",
        },
      },
      status,
    )
  }

  consola.error("HTTP error body read failed:", readError)
  let reason = ""
  if (readError instanceof Error) {
    reason = readError.message
  } else if (typeof readError === "string") {
    reason = readError
  }
  let message = "Failed to read upstream error body"
  if (reason) {
    message = `${message}: ${reason}`
  }
  return c.json(
    {
      error: {
        message,
        type: "error",
      },
    },
    status,
  )
}

const forwardHttpError = async (
  c: Context,
  error: HTTPError,
): Promise<Response> => {
  applyForwardableErrorHeaders(c, error.response)

  const status = error.response.status as ContentfulStatusCode
  const bodyResult = await readHttpErrorBody(error)
  if (!bodyResult.ok) {
    return forwardHttpErrorReadFailure(c, {
      status,
      readError: bodyResult.readError,
    })
  }

  let errorJson: unknown
  try {
    errorJson = JSON.parse(bodyResult.text)
  } catch {
    errorJson = bodyResult.text
  }
  consola.error("HTTP error:", errorJson)
  if (isUpstreamErrorResponse(errorJson)) {
    return c.json(errorJson, status)
  }
  return c.json(
    {
      error: {
        message: bodyResult.text,
        type: "error",
      },
    },
    status,
  )
}

type UpstreamTimeoutError =
  UpstreamHeadersTimeoutError | UpstreamStreamInactivityTimeoutError

const isUpstreamTimeoutError = (
  error: unknown,
): error is UpstreamTimeoutError =>
  error instanceof UpstreamHeadersTimeoutError
  || error instanceof UpstreamStreamInactivityTimeoutError

function getErrorMessage(error: unknown): string {
  try {
    if (typeof error === "object" && error !== null && "message" in error) {
      const { message } = error
      if (typeof message === "string") return message
    }
    return String(error)
  } catch {
    return "Unknown error"
  }
}

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === "AbortError"

type UpstreamErrorResponse = Record<string, unknown> & {
  error: Record<string, unknown>
}

const isUpstreamErrorResponse = (
  value: unknown,
): value is UpstreamErrorResponse => {
  if (typeof value !== "object" || value === null || !("error" in value)) {
    return false
  }
  const error = value.error
  return typeof error === "object" && error !== null && !Array.isArray(error)
}
