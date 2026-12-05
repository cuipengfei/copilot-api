import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import type { Server } from "bun"

import type { TelemetryRequestContext } from "~/services/telemetry/types"

import type { ChatCompletionsPayload } from "../src/lib/types/chat-completions"

import {
  HTTPError,
  UpstreamStreamInactivityTimeoutError,
} from "../src/lib/http/error"
import {
  ensureChatCompletionOkResponse,
  stripReasoningFields,
  type EnsureChatCompletionOkResponseOptions,
} from "../src/services/copilot/chat-completions-compat"
import * as telemetryModule from "../src/services/telemetry/telemetry"
import {
  createAbortError,
  createFailingBodyResponse,
  createUnreadBodyResponse,
  forwardErrorRequest,
  PARTIAL_ERROR_BODY_MARKER,
} from "./fixtures/error-body-response"

test("重试仅移除 assistant 的 reasoning 字段并保留工具调用", () => {
  const payload: ChatCompletionsPayload = {
    model: "local-model",
    stream: true,
    messages: [
      { role: "user", content: "继续处理" },
      {
        role: "assistant",
        content: "调用工具",
        reasoning_opaque: "signature",
        reasoning_text: "reasoning",
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "read", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "call-1", content: "结果" },
    ],
  }
  const original = structuredClone(payload)

  const stripped = stripReasoningFields(payload)

  expect(payload).toEqual(original)
  expect(stripped.messages[1]).toEqual({
    role: "assistant",
    content: "调用工具",
    tool_calls: original.messages[1].tool_calls,
  })
  expect(stripped.messages[0]).toBe(payload.messages[0])
  expect(stripped.messages[2]).toBe(payload.messages[2])
  expect(stripped.model).toBe(payload.model)
  expect(stripped.stream).toBe(true)
})

test("没有 reasoning 字段的请求保持原有内容", () => {
  const payload: ChatCompletionsPayload = {
    model: "local-model",
    messages: [{ role: "assistant", content: "已有回答" }],
  }

  expect(stripReasoningFields(payload)).toEqual(payload)
})

describe("ensureChatCompletionOkResponse against local HTTP server", () => {
  afterEach(() => {
    mock.restore()
  })

  const runWithServer = async (
    respond: (count: number) => Response,
    run: (url: string, bodies: Array<unknown>) => Promise<void>,
  ): Promise<void> => {
    const bodies: Array<unknown> = []
    let count = 0
    const server: Server<undefined> = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        count += 1
        bodies.push(await request.json())
        return respond(count)
      },
    })
    try {
      await run(server.url.href, bodies)
    } finally {
      await server.stop(true)
    }
  }

  const thinkingError = () =>
    Response.json(
      { error: { message: "thinking block signature invalid" } },
      { status: 400 },
    )

  const reasoningPayload = (): ChatCompletionsPayload => ({
    model: "local-model",
    stream: false,
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "answer",
        reasoning_opaque: "sig",
        reasoning_text: "thought",
      },
    ],
  })

  const makeOptions = (
    payload: ChatCompletionsPayload,
  ): Omit<EnsureChatCompletionOkResponseOptions, "url" | "response"> => {
    const start = Date.now()
    const telemetryContext: TelemetryRequestContext = {
      requestId: "compat-request",
      turnIndex: 0,
      model: payload.model,
      sampled: true,
      conversationId: "compat-conversation",
      issuedAt: start,
      languageId: "typescript",
      mode: "ask",
      participant: "github.copilot.default",
      isAgent: 0,
      messageId: "compat-message",
      clientCompletionId: "compat-completion",
      totalCharacters: 8,
      totalLines: 1,
      lineCount: 1,
      linesAdded: 0,
      linesRemoved: 0,
      editCount: 0,
      editLineCount: 0,
    }

    return {
      payload,
      headers: {},
      start,
      modelCallId: "test-call",
      telemetryContext,
    }
  }

  test("passes through ok responses without sending requests", async () => {
    await runWithServer(
      () => Response.json({ ok: true }),
      async (url, bodies) => {
        const response = Response.json({ ok: true })
        const result = await ensureChatCompletionOkResponse({
          url,
          response,
          ...makeOptions(reasoningPayload()),
        })
        expect(result.ok).toBe(true)
        expect(bodies).toHaveLength(0)
      },
    )
  })

  test("retries once with reasoning fields stripped on thinking block error", async () => {
    const payload = reasoningPayload()
    const original = structuredClone(payload)

    await runWithServer(
      () => Response.json({ ok: true }),
      async (url, bodies) => {
        const result = await ensureChatCompletionOkResponse({
          url,
          response: thinkingError(),
          ...makeOptions(payload),
        })
        expect(result.ok).toBe(true)
        expect(bodies).toHaveLength(1)
        const retryBody = bodies[0] as ChatCompletionsPayload
        expect(retryBody.messages[1]).toEqual({
          role: "assistant",
          content: "answer",
        })
        expect(payload).toEqual(original)
      },
    )
  })

  test("throws HTTPError mentioning retry when the retry attempt fails", async () => {
    await runWithServer(
      () => thinkingError(),
      async (url, bodies) => {
        let error: unknown
        try {
          await ensureChatCompletionOkResponse({
            url,
            response: thinkingError(),
            ...makeOptions(reasoningPayload()),
          })
        } catch (caught) {
          error = caught
        }
        expect(error).toBeInstanceOf(HTTPError)
        expect((error as HTTPError).message).toBe(
          "Failed to create chat completions (after retry)",
        )
        expect(bodies).toHaveLength(1)
      },
    )
  })

  test("throws HTTPError without retry when error matches no retry condition", async () => {
    await runWithServer(
      () =>
        Response.json({ error: { message: "rate limited" } }, { status: 429 }),
      async (url, bodies) => {
        let error: unknown
        try {
          await ensureChatCompletionOkResponse({
            url,
            response: Response.json(
              { error: { message: "rate limited" } },
              { status: 429 },
            ),
            ...makeOptions(reasoningPayload()),
          })
        } catch (caught) {
          error = caught
        }
        expect(error).toBeInstanceOf(HTTPError)
        expect((error as HTTPError).message).toBe(
          "Failed to create chat completions",
        )
        expect(bodies).toHaveLength(0)
      },
    )
  })

  test("throws HTTPError without retry for non-400 responses", async () => {
    await runWithServer(
      () => Response.json({ error: { message: "boom" } }, { status: 500 }),
      async (url, bodies) => {
        let error: unknown
        try {
          await ensureChatCompletionOkResponse({
            url,
            response: Response.json(
              { error: { message: "boom" } },
              { status: 500 },
            ),
            ...makeOptions(reasoningPayload()),
          })
        } catch (caught) {
          error = caught
        }
        expect(error).toBeInstanceOf(HTTPError)
        expect((error as HTTPError).message).toBe(
          "Failed to create chat completions",
        )
        expect(bodies).toHaveLength(0)
      },
    )
  })

  test.each([429, 500])(
    "HTTP %i 跳过 clone 与预读并保留错误遥测",
    async (status) => {
      const trackErrorSpy = spyOn(
        telemetryModule,
        "trackResponseError",
      ).mockImplementation(() => {})
      await runWithServer(
        () => Response.json({ ok: true }),
        async (url, bodies) => {
          const rawBody = JSON.stringify({
            error: { message: "thinking block signature invalid" },
          })
          const { response, getPullCount } = createUnreadBodyResponse({
            status,
            headers: {
              "retry-after": "12",
              "x-github-request-id": `gh-skip-${status}`,
              "x-request-id": `req-skip-${status}`,
            },
            body: rawBody,
          })
          const cloneSpy = spyOn(response, "clone")
          let error: unknown
          try {
            await ensureChatCompletionOkResponse({
              url,
              response,
              ...makeOptions(reasoningPayload()),
            })
          } catch (caught) {
            error = caught
          }

          expect(error).toBeInstanceOf(HTTPError)
          const httpError = error as HTTPError
          expect(httpError.message).toBe("Failed to create chat completions")
          expect(httpError.response).toBe(response)
          expect(httpError.cause).toBeUndefined()
          expect(cloneSpy).not.toHaveBeenCalled()
          expect(getPullCount()).toBe(0)
          expect(response.bodyUsed).toBe(false)
          expect(bodies).toHaveLength(0)
          expect(trackErrorSpy).toHaveBeenCalledTimes(1)
          expect(trackErrorSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              apiType: "chatCompletions",
              model: "local-model",
              statusCode: status,
              modelCallId: "test-call",
              conversationId: "compat-conversation",
              gitHubRequestId: `gh-skip-${status}`,
            }),
          )
          expect(await response.text()).toBe(rawBody)
        },
      )
    },
  )

  test.each([
    { label: "plain text", body: "thinking block signature invalid" },
    { label: "empty body", body: "" },
    {
      label: "malformed JSON",
      body: '{"error":{"message":"thinking block signature invalid"',
    },
  ])("非 JSON 的 400 错误（$label）保留响应原文且不重试", async ({ body }) => {
    await runWithServer(
      () => Response.json({ ok: true }),
      async (url, bodies) => {
        const response = new Response(body, {
          status: 400,
          headers: { "x-request-id": "req-non-json" },
        })
        let error: unknown
        try {
          await ensureChatCompletionOkResponse({
            url,
            response,
            ...makeOptions(reasoningPayload()),
          })
        } catch (caught) {
          error = caught
        }
        expect(error).toBeInstanceOf(HTTPError)
        const httpError = error as HTTPError
        expect(httpError.response).toBe(response)
        expect(httpError.cause).toBeUndefined()
        expect(bodies).toHaveLength(0)

        const forwarded = await forwardErrorRequest(httpError)
        expect(forwarded.status).toBe(400)
        expect(forwarded.headers.get("x-request-id")).toBe("req-non-json")
        expect(await forwarded.json()).toEqual({
          error: { message: body, type: "error" },
        })
      },
    )
  })

  test.each([
    {
      label: "stream inactivity timeout",
      createError: () => new UpstreamStreamInactivityTimeoutError(2_000),
      expectedStatus: 400,
      expectedType: "upstream_timeout",
      expectedMessage: "Upstream stream was inactive for 2000ms",
    },
    {
      label: "transport failure",
      createError: () => new Error("socket hang up"),
      expectedStatus: 400,
      expectedType: "error",
      expectedMessage: "socket hang up",
    },
    {
      label: "client abort",
      createError: () => createAbortError("client cancelled"),
      expectedStatus: 499,
      expectedType: undefined,
      expectedMessage: undefined,
    },
  ])(
    "400 预读遇到 $label 时抛带 cause 的 HTTPError、保留遥测且不二次读取",
    async ({ createError, expectedStatus, expectedType, expectedMessage }) => {
      const trackErrorSpy = spyOn(
        telemetryModule,
        "trackResponseError",
      ).mockImplementation(() => {})
      await runWithServer(
        () => Response.json({ ok: true }),
        async (url, bodies) => {
          const readError = createError()
          const { response, getPullCount } = createFailingBodyResponse({
            status: 400,
            headers: {
              "retry-after": "9",
              "x-github-request-id": "gh-chat-read-fail",
              "x-request-id": "req-chat-read-fail",
            },
            error: readError,
          })

          let error: unknown
          try {
            await ensureChatCompletionOkResponse({
              url,
              response,
              ...makeOptions(reasoningPayload()),
            })
          } catch (caught) {
            error = caught
          }

          expect(error).toBeInstanceOf(HTTPError)
          const httpError = error as HTTPError
          expect(httpError.message).toBe("Failed to create chat completions")
          expect(httpError.response).toBe(response)
          expect(httpError.cause).toBe(readError)
          expect(bodies).toHaveLength(0)
          expect(trackErrorSpy).toHaveBeenCalledTimes(1)
          expect(trackErrorSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              apiType: "chatCompletions",
              model: "local-model",
              statusCode: 400,
              modelCallId: "test-call",
              conversationId: "compat-conversation",
              gitHubRequestId: "gh-chat-read-fail",
            }),
          )

          const pullsAfterThrow = getPullCount()
          const textSpy = spyOn(response, "text")
          const forwarded = await forwardErrorRequest(httpError)
          expect(textSpy).not.toHaveBeenCalled()
          expect(getPullCount()).toBe(pullsAfterThrow)
          expect(forwarded.status).toBe(expectedStatus)
          if (expectedType === undefined || expectedMessage === undefined) {
            expect(await forwarded.text()).toBe("")
            return
          }
          expect(forwarded.headers.get("retry-after")).toBe("9")
          expect(forwarded.headers.get("x-request-id")).toBe(
            "req-chat-read-fail",
          )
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
