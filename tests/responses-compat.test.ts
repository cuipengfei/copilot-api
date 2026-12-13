import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import { createProbeCondition } from "~/services/copilot/auto-probe-prompts"
import type { Server } from "bun"

import type { ResponsesPayload } from "../src/lib/types/responses"

import {
  getAutoSessionForModel,
  invalidateAutoSession,
  registerAutoSelection,
  registerFusionSelection,
  stopProbeScheduler,
  whenProbeSchedulerIdle,
} from "~/services/copilot/auto-session"
import { getConfig } from "@copilot-api/runtime/config/config-store"
import {
  HTTPError,
  UpstreamStreamInactivityTimeoutError,
} from "../src/lib/http/error"
import { state } from "@copilot-api/runtime/state"
import {
  attachAutoSessionToken,
  getResponseErrorMessage,
} from "../src/services/copilot/auto-session-retry"
import {
  hasStrippableReasoningItem,
  sendResponsesRequestWithReasoningReplay,
} from "../src/services/copilot/responses-compat"
import {
  catchError,
  createAbortError,
  createFailingBodyResponse,
  createUnreadBodyResponse,
  forwardErrorRequest,
  PARTIAL_ERROR_BODY_MARKER,
} from "./fixtures/error-body-response"

const BELONG_MESSAGE = "input item ID does not belong to this connection"

let server: Server<undefined>
const requests: Array<{
  path: string
  body: string
  sessionToken: string | null
}> = []
let holdFirstBelong: (() => Promise<void>) | undefined

const transportConfig = {
  headersTimeoutMs: 5_000,
  streamInactivityTimeoutMs: 5_000,
}

const countFor = (path: string): number =>
  requests.filter((request) => request.path === path).length

type CapturedRequestBody = { input: Array<Record<string, unknown>> }

const firstBodyFor = (path: string): CapturedRequestBody => {
  const body = requests.find((request) => request.path === path)?.body
  if (body === undefined) throw new Error(`No request captured for ${path}`)
  return JSON.parse(body) as CapturedRequestBody
}

const lastBodyFor = (path: string): CapturedRequestBody => {
  const body = requests.filter((request) => request.path === path).at(-1)?.body
  if (body === undefined) throw new Error(`No request captured for ${path}`)
  return JSON.parse(body) as CapturedRequestBody
}

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const bodyText = await request.text()
      requests.push({
        path: url.pathname,
        body: bodyText,
        sessionToken: request.headers.get("Copilot-Session-Token"),
      })

      if (url.pathname === "/responses") {
        const sessionToken = request.headers.get("Copilot-Session-Token")
        if (
          sessionToken === "fusion-replay-token"
          || (sessionToken === "auto-replay-token"
            && request.headers.has("x-test-reject-auto"))
        ) {
          return Response.json(
            { error: { message: "session rejected" } },
            { status: 401 },
          )
        }
        const body = JSON.parse(bodyText) as CapturedRequestBody
        if (body.input.some((item) => item.encrypted_content !== undefined)) {
          return Response.json(
            { error: { message: BELONG_MESSAGE } },
            { status: 401 },
          )
        }
        return Response.json({ id: "discounted-replay-success" })
      }

      if (
        url.pathname === "/belong-by-body"
        || url.pathname === "/belong-concurrent"
      ) {
        const body = JSON.parse(bodyText) as {
          input: Array<Record<string, unknown>>
        }
        const hasEncrypted = body.input.some(
          (item) =>
            item.type === "reasoning" && item.encrypted_content !== undefined,
        )
        if (hasEncrypted) {
          if (
            url.pathname === "/belong-concurrent"
            && countFor(url.pathname) === 1
          ) {
            await holdFirstBelong?.()
          }
          return Response.json(
            { error: { message: BELONG_MESSAGE, code: "" } },
            { status: 401 },
          )
        }
        return Response.json({ id: "resp-ok" })
      }
      if (url.pathname === "/belong-always") {
        return Response.json(
          { error: { message: BELONG_MESSAGE, code: "" } },
          { status: 401 },
        )
      }

      if (
        url.pathname === "/belong-retry"
        || url.pathname === "/belong-retry-400"
      ) {
        if (countFor(url.pathname) === 1) {
          return Response.json(
            { error: { message: BELONG_MESSAGE, code: "" } },
            { status: url.pathname === "/belong-retry-400" ? 400 : 401 },
          )
        }
        return Response.json({ id: "resp-ok" })
      }
      if (url.pathname === "/non-belong") {
        return Response.json(
          {
            error: {
              message: "unauthorized: AuthenticateToken authentication failed",
            },
          },
          { status: 401 },
        )
      }
      if (url.pathname === "/belong-in-detail") {
        return Response.json(
          {
            error: {
              message: "input item validation failed",
              detail: "item does not belong to this connection",
            },
          },
          { status: 401 },
        )
      }
      if (url.pathname === "/belong-uppercase") {
        if (countFor(url.pathname) === 1) {
          return Response.json(
            {
              error: {
                message: "input item ID does not BELONG to this connection",
              },
            },
            { status: 401 },
          )
        }
        return Response.json({ id: "resp-ok" })
      }
      if (url.pathname === "/server-error") {
        return Response.json(
          { error: { message: BELONG_MESSAGE } },
          { status: 500 },
        )
      }
      if (url.pathname === "/non-strippable") {
        return Response.json(
          { error: { message: BELONG_MESSAGE } },
          { status: 401 },
        )
      }
      if (url.pathname === "/raw-error") {
        const mode = url.searchParams.get("mode")
        const rawBody =
          mode === "empty" ? ""
          : mode === "malformed" ? `{"error":{"message":"${BELONG_MESSAGE}"`
          : BELONG_MESSAGE
        return new Response(rawBody, {
          status: 401,
          headers: { "x-request-id": "resp-raw-401" },
        })
      }
      return Response.json({ id: "resp-ok" })
    },
  })
})

afterAll(() => server.stop(true))

describe("hasStrippableReasoningItem", () => {
  test("reasoning item with encrypted_content is strippable", () => {
    expect(
      hasStrippableReasoningItem({
        model: "gpt-test",
        input: [
          { role: "user", content: "hi" },
          {
            type: "reasoning",
            id: "r-1",
            summary: [],
            encrypted_content: "enc",
          },
        ],
      }),
    ).toBe(true)
  })

  test("reasoning item without encrypted_content is not strippable", () => {
    expect(
      hasStrippableReasoningItem({
        model: "gpt-test",
        input: [{ type: "reasoning", id: "r-1", summary: [] }],
      }),
    ).toBe(false)
  })

  test("payload without array input is not strippable", () => {
    expect(
      hasStrippableReasoningItem({ model: "gpt-test", input: "plain text" }),
    ).toBe(false)
  })
})

describe("getResponseErrorMessage", () => {
  test("reads string error.message from a real Response", async () => {
    const response = new Response(
      JSON.stringify({ error: { message: BELONG_MESSAGE } }),
      { status: 401 },
    )
    expect(await getResponseErrorMessage(response)).toBe(BELONG_MESSAGE)
  })

  test("returns undefined for non-string error.message", async () => {
    const response = new Response(JSON.stringify({ error: { message: 42 } }), {
      status: 401,
    })
    expect(await getResponseErrorMessage(response)).toBeUndefined()
  })

  test("returns undefined for a non-JSON body", async () => {
    const response = new Response("not json", { status: 401 })
    expect(await getResponseErrorMessage(response)).toBeUndefined()
  })
})

describe("sendResponsesRequestWithReasoningReplay", () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    state.responsesReplayLearned.clear()
    mock.restore()
  })

  const withMockedFetch = async (
    responder: () => Response | Promise<Response>,
    run: (fetchMock: ReturnType<typeof mock>) => Promise<void>,
  ): Promise<void> => {
    const fetchMock = mock(() => Promise.resolve(responder()))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    try {
      await run(fetchMock)
    } finally {
      globalThis.fetch = originalFetch
    }
  }

  const strippablePayload = (): ResponsesPayload => ({
    model: "gpt-test",
    input: [
      { role: "user", content: "hi" },
      {
        type: "reasoning",
        id: "r-1",
        summary: [],
        encrypted_content: "enc-abc",
      },
    ],
  })

  const urlFor = (path: string): string => new URL(path, server.url).href

  test.each([
    { status: 400, path: "/belong-retry-400" },
    { status: 401, path: "/belong-retry" },
  ])(
    "HTTP $status with belong in error.message retries once with reasoning stripped",
    async ({ path }) => {
      const payload = strippablePayload()
      const response = await sendResponsesRequestWithReasoningReplay(
        urlFor(path),
        { payload, headers: {}, transportConfig },
      )

      expect(response.status).toBe(200)
      expect(countFor(path)).toBe(2)
      expect(
        firstBodyFor(path).input.find((item) => item.type === "reasoning"),
      ).toMatchObject({ encrypted_content: "enc-abc" })
      expect(
        lastBodyFor(path).input.find((item) => item.type === "reasoning"),
      ).toEqual({ id: "r-1", type: "reasoning", summary: [] })
      expect(
        (payload.input as Array<Record<string, unknown>>).find(
          (item) => item.type === "reasoning",
        ),
      ).not.toHaveProperty("encrypted_content")
    },
  )

  test("4xx without belong marker does not retry", async () => {
    const response = await sendResponsesRequestWithReasoningReplay(
      urlFor("/non-belong"),
      { payload: strippablePayload(), headers: {}, transportConfig },
    )

    expect(response.status).toBe(401)
    expect(countFor("/non-belong")).toBe(1)
  })

  test("belong outside error.message does not retry", async () => {
    const response = await sendResponsesRequestWithReasoningReplay(
      urlFor("/belong-in-detail"),
      { payload: strippablePayload(), headers: {}, transportConfig },
    )

    expect(response.status).toBe(401)
    expect(countFor("/belong-in-detail")).toBe(1)
  })

  test("belong match ignores case", async () => {
    const response = await sendResponsesRequestWithReasoningReplay(
      urlFor("/belong-uppercase"),
      { payload: strippablePayload(), headers: {}, transportConfig },
    )

    expect(response.status).toBe(200)
    expect(countFor("/belong-uppercase")).toBe(2)
    expect(
      lastBodyFor("/belong-uppercase").input.find(
        (item) => item.type === "reasoning",
      ),
    ).toEqual({ id: "r-1", type: "reasoning", summary: [] })
  })

  test("non-4xx does not retry even with belong marker", async () => {
    const response = await sendResponsesRequestWithReasoningReplay(
      urlFor("/server-error"),
      { payload: strippablePayload(), headers: {}, transportConfig },
    )

    expect(response.status).toBe(500)
    expect(countFor("/server-error")).toBe(1)
  })

  test("4xx with belong does not retry when payload has no encrypted_content", async () => {
    const response = await sendResponsesRequestWithReasoningReplay(
      urlFor("/non-strippable"),
      {
        payload: {
          model: "gpt-test",
          input: [{ role: "user", content: "hi" }],
        },
        headers: {},
        transportConfig,
      },
    )

    expect(response.status).toBe(401)
    expect(countFor("/non-strippable")).toBe(1)
  })

  test("success on first send does not retry", async () => {
    const response = await sendResponsesRequestWithReasoningReplay(
      urlFor("/ok"),
      { payload: strippablePayload(), headers: {}, transportConfig },
    )

    expect(response.status).toBe(200)
    expect(countFor("/ok")).toBe(1)
  })

  test.each([
    {
      label: "non-4xx (500) with strippable reasoning",
      status: 500,
      strippable: true,
    },
    {
      label: "4xx (401) without strippable reasoning",
      status: 401,
      strippable: false,
    },
  ])(
    "skips cloning and pre-reading when precondition misses ($label)",
    async ({ status, strippable }) => {
      const rawBody = JSON.stringify({ error: { message: BELONG_MESSAGE } })
      const { response } = createUnreadBodyResponse({
        status,
        headers: { "x-request-id": `resp-skip-${status}` },
        body: rawBody,
      })
      const cloneSpy = spyOn(Response.prototype, "clone")
      const payload: ResponsesPayload =
        strippable ? strippablePayload() : (
          {
            model: "gpt-test",
            input: [{ role: "user", content: "hi" }],
          }
        )

      await withMockedFetch(
        () => response,
        async (fetchMock) => {
          const result = await sendResponsesRequestWithReasoningReplay(
            "http://127.0.0.1/responses",
            { payload, headers: {}, transportConfig },
          )

          expect(result.status).toBe(status)
          expect(fetchMock).toHaveBeenCalledTimes(1)
          expect(cloneSpy).not.toHaveBeenCalled()
          expect(result.bodyUsed).toBe(false)
          expect(await result.text()).toBe(rawBody)
        },
      )
    },
  )

  test.each([
    { label: "plain text", mode: "text", expectedBody: BELONG_MESSAGE },
    { label: "empty body", mode: "empty", expectedBody: "" },
    {
      label: "malformed JSON",
      mode: "malformed",
      expectedBody: `{"error":{"message":"${BELONG_MESSAGE}"`,
    },
  ])(
    "4xx non-JSON ($label) does not retry and preserves original response for forwarding",
    async ({ mode, expectedBody }) => {
      const before = countFor("/raw-error")
      const response = await sendResponsesRequestWithReasoningReplay(
        urlFor(`/raw-error?mode=${mode}`),
        {
          payload: strippablePayload(),
          headers: {},
          transportConfig,
          reasoningReplayIdentity: `raw-${mode}`,
        },
      )

      expect(response.status).toBe(401)
      expect(countFor("/raw-error") - before).toBe(1)
      expect(state.responsesReplayLearned.size).toBe(0)

      const forwarded = await forwardErrorRequest(
        new HTTPError("Failed to create responses", response),
      )
      expect(forwarded.status).toBe(401)
      expect(forwarded.headers.get("x-request-id")).toBe("resp-raw-401")
      expect(await forwarded.json()).toEqual({
        error: { message: expectedBody, type: "error" },
      })
    },
  )

  test.each([
    {
      label: "stream inactivity timeout",
      createError: () => new UpstreamStreamInactivityTimeoutError(2_000),
      expectedStatus: 401,
      expectedType: "upstream_timeout",
      expectedMessage: "Upstream stream was inactive for 2000ms",
    },
    {
      label: "transport failure",
      createError: () => new Error("connection reset by peer"),
      expectedStatus: 401,
      expectedType: "error",
      expectedMessage: "connection reset by peer",
    },
    {
      label: "client abort",
      createError: () => createAbortError("client cancelled"),
      expectedStatus: 499,
      expectedType: undefined,
      expectedMessage: undefined,
    },
  ])(
    "4xx pre-read $label throws HTTPError with cause and avoids re-reading",
    async ({ createError, expectedStatus, expectedType, expectedMessage }) => {
      const readError = createError()
      const { response, getPullCount } = createFailingBodyResponse({
        status: 401,
        headers: {
          "retry-after": "7",
          "x-request-id": "resp-read-fail",
        },
        error: readError,
      })

      await withMockedFetch(
        () => response,
        async (fetchMock) => {
          const error = await catchError(
            sendResponsesRequestWithReasoningReplay(
              "http://127.0.0.1/responses",
              {
                payload: strippablePayload(),
                headers: {},
                transportConfig,
                reasoningReplayIdentity: "read-fail-session",
              },
            ),
          )
          expect(error).toBeInstanceOf(HTTPError)
          const httpError = error as HTTPError
          expect(httpError.response.status).toBe(401)
          expect(httpError.response.headers.get("x-request-id")).toBe(
            "resp-read-fail",
          )
          expect(httpError.cause).toBe(readError)
          expect(fetchMock).toHaveBeenCalledTimes(1)
          expect(state.responsesReplayLearned.size).toBe(0)

          const pullsAfterThrow = getPullCount()
          const textSpy = spyOn(httpError.response, "text")
          const forwarded = await forwardErrorRequest(httpError)
          expect(textSpy).not.toHaveBeenCalled()
          expect(getPullCount()).toBe(pullsAfterThrow)
          expect(forwarded.status).toBe(expectedStatus)
          if (expectedType === undefined || expectedMessage === undefined) {
            expect(await forwarded.text()).toBe("")
            return
          }
          expect(forwarded.headers.get("retry-after")).toBe("7")
          expect(forwarded.headers.get("x-request-id")).toBe("resp-read-fail")
          const forwardedBody = (await forwarded.json()) as {
            error: { type: string; message: string }
          }
          expect(forwardedBody.error.type).toBe(expectedType)
          expect(forwardedBody.error.message).toContain(expectedMessage)
          expect(forwardedBody.error.message).not.toContain(
            PARTIAL_ERROR_BODY_MARKER,
          )
        },
      )
    },
  )
})

describe("reasoning replay learning cache", () => {
  const urlFor = (path: string): string => new URL(path, server.url).href

  const payloadFor = (model: string): ResponsesPayload => ({
    model,
    input: [
      { role: "user", content: "hi" },
      {
        type: "reasoning",
        id: "r-1",
        summary: [],
        encrypted_content: "enc-abc",
      },
    ],
  })

  const sendCounted = async (
    path: string,
    identity: string | undefined,
    {
      model = "gpt-test",
      headers = {},
    }: { model?: string; headers?: Record<string, string> } = {},
  ): Promise<{ response: Response; attempts: number }> => {
    const before = countFor(path)
    const response = await sendResponsesRequestWithReasoningReplay(
      urlFor(path),
      {
        payload: payloadFor(model),
        headers,
        transportConfig,
        reasoningReplayIdentity: identity,
      },
    )
    return { response, attempts: countFor(path) - before }
  }

  const attemptBody = (path: string, index: number): CapturedRequestBody => {
    const body = requests.filter((request) => request.path === path)[index]
      ?.body
    if (body === undefined) throw new Error(`No attempt ${index} for ${path}`)
    return JSON.parse(body) as CapturedRequestBody
  }

  beforeEach(() => {
    state.responsesReplayLearned.clear()
  })

  test("learns genuine belong failures and skips the first attempt next time", async () => {
    const first = await sendCounted("/belong-by-body", "session-a")
    expect(first.response.status).toBe(200)
    expect(first.attempts).toBe(2)

    const second = await sendCounted("/belong-by-body", "session-a")
    expect(second.response.status).toBe(200)
    expect(second.attempts).toBe(1)
    expect(countFor("/belong-by-body")).toBe(3)
    expect(
      attemptBody("/belong-by-body", 2).input.find(
        (item) => item.type === "reasoning",
      ),
    ).toEqual({ id: "r-1", type: "reasoning", summary: [] })
  })

  test("does not share learnings across identities", async () => {
    expect((await sendCounted("/belong-by-body", "session-a")).attempts).toBe(2)
    expect((await sendCounted("/belong-by-body", "session-b")).attempts).toBe(2)
  })

  test("does not share learnings across models", async () => {
    const modelA = await sendCounted("/belong-by-body", "session-a", {
      model: "model-a",
    })
    const modelB = await sendCounted("/belong-by-body", "session-a", {
      model: "model-b",
    })
    expect(modelA.attempts).toBe(2)
    expect(modelB.attempts).toBe(2)
  })

  test("does not learn or reuse anything without an identity", async () => {
    expect((await sendCounted("/belong-by-body", undefined)).attempts).toBe(2)
    expect((await sendCounted("/belong-by-body", undefined)).attempts).toBe(2)
    expect(state.responsesReplayLearned.size).toBe(0)
  })

  test("does not share learnings across auth scopes", async () => {
    const authA = { headers: { Authorization: "Bearer account-a" } }
    const authB = { headers: { Authorization: "Bearer account-b" } }
    expect(
      (await sendCounted("/belong-by-body", "session-a", authA)).attempts,
    ).toBe(2)
    expect(
      (await sendCounted("/belong-by-body", "session-a", authB)).attempts,
    ).toBe(2)
    const lowercaseAuth = {
      headers: { authorization: "Bearer account-a" },
    }
    const relabeled = await sendCounted(
      "/belong-by-body",
      "session-a",
      lowercaseAuth,
    )
    expect(relabeled.attempts).toBe(1)
  })

  test("缓存保留凭据摘要且同一凭据复用已学习记录", async () => {
    const token = "local-sensitive-replay-token"
    const headers = { Authorization: `Bearer ${token}` }
    expect(
      (await sendCounted("/belong-by-body", "session-private", { headers }))
        .attempts,
    ).toBe(2)
    expect(Array.from(state.responsesReplayLearned).join("\n")).not.toContain(
      token,
    )
    expect(
      (await sendCounted("/belong-by-body", "session-private", { headers }))
        .attempts,
    ).toBe(1)
  })

  test("does not share learnings across session tokens", async () => {
    const tokenA = { headers: { "Copilot-Session-Token": "session-token-a" } }
    const tokenB = { headers: { "Copilot-Session-Token": "session-token-b" } }
    const start = countFor("/belong-by-body")
    expect(
      (await sendCounted("/belong-by-body", "session-token", tokenA)).attempts,
    ).toBe(2)
    expect(
      (await sendCounted("/belong-by-body", "session-token", tokenB)).attempts,
    ).toBe(2)
    expect(
      attemptBody("/belong-by-body", start + 2).input.find(
        (item) => item.type === "reasoning",
      ),
    ).toMatchObject({ encrypted_content: "enc-abc" })
    expect(
      (await sendCounted("/belong-by-body", "session-token", tokenB)).attempts,
    ).toBe(1)
    const learned = Array.from(state.responsesReplayLearned).join("\n")
    expect(learned).not.toContain("session-token-a")
    expect(learned).not.toContain("session-token-b")
  })

  test("reads the session token header in either case", async () => {
    const canonical = {
      headers: { "Copilot-Session-Token": "session-token-a" },
    }
    expect(
      (await sendCounted("/belong-by-body", "session-token", canonical))
        .attempts,
    ).toBe(2)
    const lowercase = {
      headers: { "copilot-session-token": "session-token-a" },
    }
    expect(
      (await sendCounted("/belong-by-body", "session-token", lowercase))
        .attempts,
    ).toBe(1)
  })

  test("does not share learnings between tokenless and token requests", async () => {
    expect(
      (await sendCounted("/belong-by-body", "session-token")).attempts,
    ).toBe(2)
    expect(
      (
        await sendCounted("/belong-by-body", "session-token", {
          headers: { "Copilot-Session-Token": "session-token-a" },
        })
      ).attempts,
    ).toBe(2)
  })

  test("does not learn from non-belong, non-message, or non-4xx failures", async () => {
    expect((await sendCounted("/non-belong", "session-a")).attempts).toBe(1)
    expect((await sendCounted("/belong-in-detail", "session-a")).attempts).toBe(
      1,
    )
    expect((await sendCounted("/server-error", "session-a")).attempts).toBe(1)
    expect(state.responsesReplayLearned.size).toBe(0)
  })

  test("keeps the original error response readable after the belong check", async () => {
    const { response } = await sendCounted("/non-belong", "session-a")
    const body = (await response.json()) as { error: { message: string } }
    expect(body.error.message).toContain("unauthorized")
  })

  test("does not loop when the retry also fails", async () => {
    expect((await sendCounted("/belong-always", "session-a")).attempts).toBe(2)
    expect((await sendCounted("/belong-always", "session-a")).attempts).toBe(1)
    expect(state.responsesReplayLearned.size).toBe(1)
  })

  test("并发重复学习保留首次插入顺序，最早身份被淘汰后重新尝试", async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    holdFirstBelong = async () => {
      entered.resolve()
      await release.promise
    }
    const heldRequest = sendResponsesRequestWithReasoningReplay(
      urlFor("/belong-concurrent"),
      {
        payload: payloadFor("gpt-test"),
        headers: {},
        transportConfig,
        reasoningReplayIdentity: "concurrent",
      },
    )
    try {
      await entered.promise
      expect(
        (await sendCounted("/belong-concurrent", "concurrent")).attempts,
      ).toBe(2)
      for (let index = 0; index < 1023; index += 1) {
        state.responsesReplayLearned.add(`seed-${index}`)
      }
      release.resolve()
      expect((await heldRequest).status).toBe(200)
      expect(
        (await sendCounted("/belong-concurrent", "overflow")).attempts,
      ).toBe(2)
      expect(
        (await sendCounted("/belong-concurrent", "concurrent")).attempts,
      ).toBe(2)
    } finally {
      release.resolve()
      holdFirstBelong = undefined
      await heldRequest
    }
  })

  test("bounds the learning cache at 1024 entries with FIFO eviction", async () => {
    for (let index = 0; index < 1024; index += 1) {
      state.responsesReplayLearned.add(`seed-${index}`)
    }

    expect((await sendCounted("/belong-by-body", "overflow")).attempts).toBe(2)
    expect(state.responsesReplayLearned.size).toBe(1024)
    expect(state.responsesReplayLearned.has("seed-0")).toBe(false)
    expect(state.responsesReplayLearned.has("seed-1")).toBe(true)
    expect((await sendCounted("/belong-by-body", "overflow")).attempts).toBe(1)
  })
})

describe("discount downgrade and reasoning replay stay independent", () => {
  const originalToken = state.copilotToken
  const originalModels = state.models
  const originalDiscovery = getConfig().autoDiscovery
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    invalidateAutoSession()
    getConfig().autoDiscovery = undefined
    state.responsesReplayLearned.clear()
    state.copilotToken = "replay-discount-auth"
    state.models = {
      object: "list",
      data: [{ id: "gpt-test", supported_endpoints: ["/responses"] }],
    } as typeof state.models
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : input.toString(),
      )
      if (url.origin === server.url.origin) return originalFetch(input, init)
      if (url.pathname === "/auto" || url.pathname === "/model/fusion") {
        return Promise.resolve(
          Response.json(
            { error: { message: "local discovery disabled" } },
            { status: 403 },
          ),
        )
      }
      return Promise.reject(new Error("unexpected upstream URL"))
    }) as typeof fetch
    expect(
      registerAutoSelection(
        {
          selected_model: {
            id: "gpt-test",
            supported_endpoints: ["/responses"],
          },
          session_token: "auto-replay-token",
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        },
        createProbeCondition({
          source: "auto",
          tier: "balance",
          prompt: "hello",
        }),
      ),
    ).toBe(true)
    expect(
      registerFusionSelection(
        {
          planVersion: "2" as const,
          fusionPattern: "solo",
          steps: [{ modelId: "gpt-test" }],
          sessionToken: "fusion-replay-token",
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        },
        createProbeCondition({
          source: "fusion",
          planVersion: "2",
          fusionMode: "hydrafusion",
          prompt: "hello",
        }),
      ),
    ).toBe(true)
  })

  afterEach(() => {
    invalidateAutoSession()
    state.responsesReplayLearned.clear()
    state.copilotToken = originalToken
    state.models = originalModels
    getConfig().autoDiscovery = originalDiscovery
  })

  afterAll(async () => {
    stopProbeScheduler()
    await whenProbeSchedulerIdle()
    globalThis.fetch = originalFetch
  })

  test.each([false, true])(
    "belong retries separately after discount fallback (reject Auto: %s)",
    async (rejectAuto) => {
      const start = requests.length
      const headers: Record<string, string> = {
        Authorization: `Bearer ${state.copilotToken}`,
      }
      if (rejectAuto) headers["x-test-reject-auto"] = "1"
      await attachAutoSessionToken(headers, "gpt-test", "/responses")
      const payload: ResponsesPayload = {
        model: "gpt-test",
        input: [
          { role: "user", content: "keep this input" },
          {
            type: "reasoning",
            id: "reasoning-discount",
            summary: [],
            encrypted_content: "encrypted-discount",
          },
        ],
      }

      const response = await sendResponsesRequestWithReasoningReplay(
        new URL("/responses", server.url).href,
        {
          headers,
          payload,
          transportConfig,
          reasoningReplayIdentity: "discount-replay",
        },
      )

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ id: "discounted-replay-success" })
      const attempts = requests.slice(start)
      expect(attempts.map((request) => request.sessionToken)).toEqual(
        rejectAuto ?
          ["fusion-replay-token", "auto-replay-token", null, null]
        : ["fusion-replay-token", "auto-replay-token", "auto-replay-token"],
      )
      for (const attempt of attempts) {
        expect((JSON.parse(attempt.body) as ResponsesPayload).model).toBe(
          "gpt-test",
        )
      }
      const encryptedBeforeReplay = JSON.parse(
        attempts.at(-2)!.body,
      ) as CapturedRequestBody
      expect(
        encryptedBeforeReplay.input.find((item) => item.type === "reasoning"),
      ).toHaveProperty("encrypted_content", "encrypted-discount")
      const strippedRetry = JSON.parse(
        attempts.at(-1)!.body,
      ) as CapturedRequestBody
      expect(
        strippedRetry.input.find((item) => item.type === "reasoning"),
      ).not.toHaveProperty("encrypted_content")
      const selection = await getAutoSessionForModel({
        model: "gpt-test",
        endpoint: "/responses",
        waitForDiscovery: false,
      })
      expect(selection?.source).toBe(rejectAuto ? undefined : "auto")
    },
  )
})
