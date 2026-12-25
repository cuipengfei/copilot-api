import { describe, expect, mock, test } from "bun:test"

import {
  HTTPError,
  UpstreamHeadersTimeoutError,
  UpstreamStreamInactivityTimeoutError,
} from "~/lib/http/error"
import {
  createAbortError,
  forwardErrorRequest as forward,
} from "./fixtures/error-body-response"

interface StructuredErrorBody {
  error: {
    type: string
    message: string
  }
}

const encoder = new TextEncoder()
const PARTIAL_ERROR_BODY = '{"error":{"message":"partial-upstream-body'
const UNREAD_ERROR_BODY =
  '{"error":{"type":"unexpected_read","message":"should not be read"}}'

const createFailingBodyResponse = ({
  status,
  headers,
  error,
  partialBody = PARTIAL_ERROR_BODY,
}: {
  status: number
  headers?: Record<string, string>
  error: Error
  partialBody?: string
}) => {
  let sentPartial = false
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (!sentPartial && partialBody.length > 0) {
          sentPartial = true
          controller.enqueue(encoder.encode(partialBody))
          return
        }
        controller.error(error)
      },
    },
    { highWaterMark: 0 },
  )
  return new Response(body, { status, headers })
}

const createUnreadBodyResponse = ({
  status,
  headers,
  onRead,
}: {
  status: number
  headers?: Record<string, string>
  onRead: () => void
}) => {
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        onRead()
        controller.enqueue(encoder.encode(UNREAD_ERROR_BODY))
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
  return new Response(body, { status, headers })
}

const forwardHttp = (response: Response) =>
  forward(new HTTPError("Upstream request failed", response))

describe("upstream error forwarding", () => {
  test.each([
    {
      error: {
        type: "invalid_request_error",
        message: "Unsupported reasoning effort",
        code: "invalid_value",
        param: "reasoning.effort",
      },
    },
    {
      error: {
        type: "usage_limit_reached",
        message: "Usage limit reached",
        plan_type: "pro",
        resets_at: 1_800_000_000,
      },
    },
    {
      type: "error",
      error: { type: "rate_limit_error", message: "Too many requests" },
      request_id: "req-123",
    },
    { error: { code: "rate_limit_exceeded" } },
  ])("preserves the upstream structured error %j", async (body) => {
    const response = await forwardHttp(Response.json(body, { status: 429 }))

    expect(response.status).toBe(429)
    expect(await response.json()).toEqual(body)
    expect(response.headers.get("retry-after")).toBeNull()
  })

  test.each([400, 401, 403, 429, 500, 502, 503])(
    "preserves retry advice and diagnostic headers for HTTP %i",
    async (status) => {
      const body = {
        error: { type: "server_error", message: "Upstream request failed" },
      }
      const response = await forwardHttp(
        Response.json(body, {
          status,
          headers: {
            "retry-after": "12",
            "x-request-id": "req-123",
            "x-oai-request-id": "oai-req-123",
            "set-cookie": "private=value",
          },
        }),
      )

      expect(response.status).toBe(status)
      expect(response.headers.get("retry-after")).toBe("12")
      expect(response.headers.get("x-request-id")).toBe("req-123")
      expect(response.headers.get("x-oai-request-id")).toBe("oai-req-123")
      expect(response.headers.get("set-cookie")).toBeNull()
      expect(await response.json()).toEqual(body)
    },
  )

  test("keeps private upstream headers out of authentication errors", async () => {
    const response = await forwardHttp(
      new Response("upstream denied", {
        status: 401,
        headers: {
          "set-cookie": "upstream-session=secret; Path=/",
          "www-authenticate": "Bearer realm=upstream",
          "x-upstream-private": "do-not-forward",
        },
      }),
    )

    expect(response.status).toBe(401)
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(response.headers.get("www-authenticate")).toBeNull()
    expect(response.headers.get("x-upstream-private")).toBeNull()
  })

  test("preserves HTTP-date retry advice", async () => {
    const retryAfter = "Wed, 01 Jan 2031 00:00:00 GMT"
    const response = await forwardHttp(
      Response.json(
        { error: { type: "server_error", message: "Service unavailable" } },
        { status: 503, headers: { "retry-after": retryAfter } },
      ),
    )

    expect(response.headers.get("retry-after")).toBe(retryAfter)
  })

  test.each([
    "upstream unavailable",
    "null",
    '{"error":"unavailable"}',
    '{"error":null}',
    '{"error":[]}',
  ])("keeps the fallback envelope for %s", async (body) => {
    const response = await forwardHttp(new Response(body, { status: 502 }))

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      error: { message: body, type: "error" },
    })
  })

  test.each([
    new UpstreamHeadersTimeoutError(1_000),
    new UpstreamStreamInactivityTimeoutError(2_000),
  ])("preserves timeout responses for %s", async (error) => {
    const response = await forward(error)

    expect(response.status).toBe(504)
    expect(await response.json()).toEqual({
      error: { message: error.message, type: "upstream_timeout" },
    })
  })

  test("preserves client cancellation responses", async () => {
    const controller = new AbortController()
    controller.abort()
    const response = await forward(new Error("Stopped"), controller.signal)

    expect(response.status).toBe(499)
    expect(await response.text()).toBe("")
  })

  test("preserves abort error responses", async () => {
    const error = new Error("Stopped")
    error.name = "AbortError"

    expect((await forward(error)).status).toBe(499)
  })

  test("preserves unexpected error responses", async () => {
    const response = await forward(new Error("Unexpected failure"))

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: { message: "Unexpected failure", type: "error" },
    })
  })

  test("preserves 429 x-* headers and strips private headers", async () => {
    const body = {
      error: { type: "rate_limit_error", message: "Too many requests" },
    }
    const response = await forwardHttp(
      Response.json(body, {
        status: 429,
        headers: {
          "retry-after": "12",
          "x-request-id": "req-429",
          "x-ratelimit-remaining": "0",
          "set-cookie": "private=value",
          "www-authenticate": "Bearer realm=upstream",
        },
      }),
    )

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("12")
    expect(response.headers.get("x-request-id")).toBe("req-429")
    expect(response.headers.get("x-ratelimit-remaining")).toBe("0")
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(response.headers.get("www-authenticate")).toBeNull()
    expect(await response.json()).toEqual(body)
  })

  test.each([
    {
      label: "429 stream inactivity timeout",
      status: 429,
      readError: new UpstreamStreamInactivityTimeoutError(2_000),
      expectedType: "upstream_timeout",
      expectedMessage: "Upstream stream was inactive for 2000ms",
    },
    {
      label: "400 stream inactivity timeout",
      status: 400,
      readError: new UpstreamStreamInactivityTimeoutError(2_000),
      expectedType: "upstream_timeout",
      expectedMessage: "Upstream stream was inactive for 2000ms",
    },
    {
      label: "500 stream inactivity timeout",
      status: 500,
      readError: new UpstreamStreamInactivityTimeoutError(2_000),
      expectedType: "upstream_timeout",
      expectedMessage: "Upstream stream was inactive for 2000ms",
    },
    {
      label: "429 headers timeout",
      status: 429,
      readError: new UpstreamHeadersTimeoutError(1_000),
      expectedType: "upstream_timeout",
      expectedMessage: "Upstream did not return headers within 1000ms",
    },
    {
      label: "400 transport error",
      status: 400,
      readError: new Error("socket hang up"),
      expectedType: "error",
      expectedMessage: "socket hang up",
    },
    {
      label: "429 transport error",
      status: 429,
      readError: new Error("socket hang up"),
      expectedType: "error",
      expectedMessage: "socket hang up",
    },
    {
      label: "500 transport error",
      status: 500,
      readError: new Error("socket hang up"),
      expectedType: "error",
      expectedMessage: "socket hang up",
    },
  ])(
    "preserves status, headers, and classification on body failure ($label)",
    async ({ status, readError, expectedType, expectedMessage }) => {
      const response = await forwardHttp(
        createFailingBodyResponse({
          status,
          headers: {
            "retry-after": "12",
            "x-request-id": "req-body-fail",
            "x-oai-request-id": "oai-body-fail",
            "x-ratelimit-remaining": "0",
            "set-cookie": "private=value",
          },
          error: readError,
        }),
      )

      expect(response.status).toBe(status)
      expect(response.headers.get("retry-after")).toBe("12")
      expect(response.headers.get("x-request-id")).toBe("req-body-fail")
      expect(response.headers.get("x-oai-request-id")).toBe("oai-body-fail")
      expect(response.headers.get("set-cookie")).toBeNull()
      if (status === 429) {
        expect(response.headers.get("x-ratelimit-remaining")).toBe("0")
      } else {
        expect(response.headers.get("x-ratelimit-remaining")).toBeNull()
      }

      const body = (await response.json()) as StructuredErrorBody
      expect(body).toEqual({
        error: {
          type: expectedType,
          message: body.error.message,
        },
      })
      expect(body.error.message).toContain(expectedMessage)
      expect(body.error.message).not.toContain("partial-upstream-body")
    },
  )

  test("returns 499 on pre-aborted client signal for HTTPError", async () => {
    const controller = new AbortController()
    controller.abort()
    const onRead = mock(() => {})
    const upstreamResponse = createUnreadBodyResponse({
      status: 429,
      headers: { "retry-after": "15" },
      onRead,
    })

    const response = await forward(
      new HTTPError("Upstream request failed", upstreamResponse),
      controller.signal,
    )

    expect(response.status).toBe(499)
    expect(response.statusText).toBe("Client Closed Request")
    expect(await response.text()).toBe("")
    expect(onRead).not.toHaveBeenCalled()
    expect(upstreamResponse.bodyUsed).toBe(false)
  })

  test("returns 499 when client aborts while reading error body", async () => {
    const controller = new AbortController()
    let sentPartial = false
    const upstreamResponse = new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(streamController) {
            if (!sentPartial) {
              sentPartial = true
              streamController.enqueue(encoder.encode(PARTIAL_ERROR_BODY))
              return
            }
            controller.abort()
            streamController.error(new Error("stream closed after abort"))
          },
        },
        { highWaterMark: 0 },
      ),
      {
        status: 429,
        headers: {
          "retry-after": "15",
          "x-request-id": "req-abort-mid-body",
        },
      },
    )

    const response = await forward(
      new HTTPError("Upstream request failed", upstreamResponse),
      controller.signal,
    )

    expect(response.status).toBe(499)
    expect(response.statusText).toBe("Client Closed Request")
    expect(await response.text()).toBe("")
  })

  test("returns 499 when reading error body throws AbortError", async () => {
    const response = await forwardHttp(
      createFailingBodyResponse({
        status: 400,
        headers: { "x-request-id": "req-abort-error" },
        error: createAbortError("Body read aborted"),
      }),
    )

    expect(response.status).toBe(499)
    expect(response.statusText).toBe("Client Closed Request")
    expect(await response.text()).toBe("")
  })

  test.each([
    {
      label: "429 stream inactivity timeout cause",
      status: 429,
      readError: new UpstreamStreamInactivityTimeoutError(3_000),
      expectedType: "upstream_timeout",
      expectedMessage: "Upstream stream was inactive for 3000ms",
    },
    {
      label: "429 headers timeout cause",
      status: 429,
      readError: new UpstreamHeadersTimeoutError(1_000),
      expectedType: "upstream_timeout",
      expectedMessage: "Upstream did not return headers within 1000ms",
    },
    {
      label: "400 transport error cause",
      status: 400,
      readError: new Error("connection reset by peer"),
      expectedType: "error",
      expectedMessage: "connection reset by peer",
    },
  ])(
    "classifies pre-attached cause without reading body ($label)",
    async ({ status, readError, expectedType, expectedMessage }) => {
      const onRead = mock(() => {})
      const upstreamResponse = createUnreadBodyResponse({
        status,
        headers: {
          "retry-after": "20",
          "x-request-id": "req-cause",
          "x-oai-request-id": "oai-cause",
          "x-ratelimit-remaining": "0",
          "set-cookie": "private=value",
        },
        onRead,
      })
      const error = Object.assign(
        new HTTPError("Upstream request failed", upstreamResponse),
        { cause: readError },
      )

      const response = await forward(error)

      expect(response.status).toBe(status)
      expect(response.headers.get("retry-after")).toBe("20")
      expect(response.headers.get("x-request-id")).toBe("req-cause")
      expect(response.headers.get("x-oai-request-id")).toBe("oai-cause")
      expect(response.headers.get("set-cookie")).toBeNull()
      if (status === 429) {
        expect(response.headers.get("x-ratelimit-remaining")).toBe("0")
      } else {
        expect(response.headers.get("x-ratelimit-remaining")).toBeNull()
      }
      expect(onRead).not.toHaveBeenCalled()
      expect(upstreamResponse.bodyUsed).toBe(false)

      const body = (await response.json()) as StructuredErrorBody
      expect(body).toEqual({
        error: {
          type: expectedType,
          message: body.error.message,
        },
      })
      expect(body.error.message).toContain(expectedMessage)
      expect(body.error.message).not.toContain("should not be read")
    },
  )

  test("includes string cause reason without reading body", async () => {
    let readCount = 0
    const readError = "socket reset while reading upstream error body"
    const upstreamResponse = createUnreadBodyResponse({
      status: 429,
      headers: {
        "retry-after": "20",
        "x-request-id": "req-cause-string",
      },
      onRead: () => {
        readCount += 1
      },
    })
    const error = Object.assign(
      new HTTPError("Upstream request failed", upstreamResponse),
      { cause: readError },
    )

    const response = await forward(error)

    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("20")
    expect(response.headers.get("x-request-id")).toBe("req-cause-string")
    expect(readCount).toBe(0)

    const body = (await response.json()) as StructuredErrorBody
    expect(body).toEqual({
      error: {
        type: "error",
        message: body.error.message,
      },
    })
    expect(body.error.message).toContain("Failed to read upstream error body")
    expect(body.error.message).toContain(readError)
    expect(body.error.message).not.toContain("should not be read")
  })

  test("returns 499 for pre-attached AbortError without read", async () => {
    const onRead = mock(() => {})
    const upstreamResponse = createUnreadBodyResponse({
      status: 400,
      headers: { "x-request-id": "req-cause-abort" },
      onRead,
    })
    const error = Object.assign(
      new HTTPError("Upstream request failed", upstreamResponse),
      { cause: createAbortError("Pre-read aborted") },
    )

    const response = await forward(error)

    expect(response.status).toBe(499)
    expect(response.statusText).toBe("Client Closed Request")
    expect(await response.text()).toBe("")
    expect(onRead).not.toHaveBeenCalled()
    expect(upstreamResponse.bodyUsed).toBe(false)
  })

  test.each([
    ["string error", "string error"],
    [42, "42"],
    [null, "null"],
    [{ message: "failed" }, "failed"],
    [{ message: "failed", toString: null }, "failed"],
    [Object.create(null) as unknown, "Unknown error"],
  ])(
    "formats non-Error throws (%p) with a string message",
    async (thrown, expected) => {
      const response = await forward(thrown)

      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({
        error: { message: expected, type: "error" },
      })
    },
  )
})
