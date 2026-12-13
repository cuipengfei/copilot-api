import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import consola from "consola"
import type { ServerSentEventMessage } from "fetch-event-stream"
import { Hono } from "hono"

import * as autoSession from "~/services/copilot/auto-session"
import {
  readEditableConfigFromDisk,
  reloadConfig,
  writeConfigToDisk,
  type AppConfig,
} from "@copilot-api/runtime/config"
import { getAttachedPremiumInfo } from "~/lib/logger"
import { getAttachedResponseHeaders } from "~/lib/response-headers"
import { clearSmartAgentCache } from "~/lib/smart-agent"
import { state } from "@copilot-api/runtime/state"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import type { ResponsesPayload } from "~/lib/types/responses"
import { isAsyncIterable } from "~/lib/utils"
import { handleCompletion } from "~/routes/chat-completions/handler"
import {
  handleWithChatCompletions,
  handleWithMessagesApi,
} from "~/routes/messages/api-flows"
import { handleResponsesViaChatCompletions } from "~/routes/responses/chat-handler"
import { createChatCompletions } from "~/services/copilot/create-chat-completions"
import { createMessages } from "~/services/copilot/create-messages"
import * as telemetryModule from "~/services/telemetry/telemetry"
import {
  formatChatSseChunk,
  getRejectedError,
} from "./fixtures/stream-lifecycle"

const PREMIUM_HEADER =
  "ent=300&ov=0.0&ovPerm=false&rem=35.5&rst=2026-04-01T00%3A00%3A00Z"

const originalFetch = globalThis.fetch
const originalState = {
  accountType: state.accountType,
  copilotApiUrl: state.copilotApiUrl,
  copilotTelemetryEnabled: state.copilotTelemetryEnabled,
  copilotToken: state.copilotToken,
  forceAgent: state.forceAgent,
  githubToken: state.githubToken,
  interactionId: state.interactionId,
  models: state.models,
  vsCodeVersion: state.vsCodeVersion,
}

let originalConfig: AppConfig
let successTelemetryCalls: Array<telemetryModule.TrackResponseSuccessOptions>
let panelTelemetryCalls: number
let ghostTelemetryCalls: number
let feedbackTelemetryCalls: number
let postResponseTelemetryCalls: number

const requireAsyncStream = (
  value: unknown,
): AsyncIterable<ServerSentEventMessage> => {
  expect(isAsyncIterable<ServerSentEventMessage>(value)).toBe(true)
  if (!isAsyncIterable<ServerSentEventMessage>(value)) {
    throw new Error("Expected async iterable SSE stream")
  }
  return value
}

const chatSseChunk = formatChatSseChunk.bind(undefined, {
  id: "chatcmpl-1",
  model: "gpt-5.4-stream-actual",
})

const messagesStartSse = (model: string): string =>
  `event: message_start\ndata: ${JSON.stringify({
    type: "message_start",
    message: {
      id: "msg-1",
      type: "message",
      role: "assistant",
      content: [],
      model,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  })}\n\n`

const messagesDeltaSse = (text: string): string =>
  `event: content_block_delta\ndata: ${JSON.stringify({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text },
  })}\n\n`

const messagesStopSse = (): string =>
  `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`

const installMockSseFetch = (options: {
  mode: "open" | "eof" | "error"
  firstChunk: string
  error?: Error
  requestIdHeader?: string
}): {
  body: ReadableStream<Uint8Array> | undefined
  cancelledBodies: number
  signal: AbortSignal | undefined
} => {
  const encoder = new TextEncoder()
  const tracker = {
    body: undefined as ReadableStream<Uint8Array> | undefined,
    cancelledBodies: 0,
    signal: undefined as AbortSignal | undefined,
  }
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = mock(
    (_input: string | URL | Request, init?: RequestInit) => {
      tracker.signal = init?.signal as AbortSignal
      let pulls = 0
      tracker.body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1
          if (pulls === 1) {
            controller.enqueue(encoder.encode(options.firstChunk))
            if (options.mode === "eof") controller.close()
            return
          }
          if (options.mode === "error") {
            controller.error(options.error ?? new Error("upstream read failed"))
          }
        },
        cancel() {
          tracker.cancelledBodies += 1
        },
      })
      return Promise.resolve(
        new Response(tracker.body, {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "x-quota-snapshot-premium_interactions": PREMIUM_HEADER,
            ...(options.requestIdHeader ?
              { "x-github-request-id": options.requestIdHeader }
            : {}),
          },
        }),
      )
    },
  ) as unknown as typeof fetch

  return tracker
}

const startLoopbackPairServer = (options: {
  isRequestA: (tag: string | undefined) => boolean
  aFirst: string
  bFirst: string
  bRest: string
  headerPrefix: string
}) => {
  const encoder = new TextEncoder()
  const abortedA = Promise.withResolvers<void>()
  const releaseB = Promise.withResolvers<void>()
  let abortedB = false
  const controllers: Array<ReadableStreamDefaultController<Uint8Array>> = []
  const deadline = Promise.withResolvers<never>()
  const timer = setTimeout(
    () =>
      deadline.reject(
        new Error(`Loopback ${options.headerPrefix} concurrency timed out`),
      ),
    2000,
  )

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as {
        messages?: Array<{ content?: string }>
      }
      const isA = options.isRequestA(body.messages?.[0]?.content)
      let currentController:
        ReadableStreamDefaultController<Uint8Array> | undefined
      request.signal.addEventListener(
        "abort",
        () => {
          if (isA) {
            abortedA.resolve()
            try {
              currentController?.close()
            } catch {
              // Ignore if already closed.
            }
          } else {
            abortedB = true
          }
        },
        { once: true },
      )
      return new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            currentController = controller
            controllers.push(controller)
            controller.enqueue(
              encoder.encode(isA ? options.aFirst : options.bFirst),
            )
            if (isA) return
            await releaseB.promise
            controller.enqueue(encoder.encode(options.bRest))
            controller.close()
          },
        }),
        {
          headers: {
            "content-type": "text/event-stream",
            "x-github-request-id": `${options.headerPrefix}-${isA ? "a" : "b"}`,
          },
        },
      )
    },
  })

  return {
    abortedA: abortedA.promise,
    deadline: deadline.promise,
    isBAborted: () => abortedB,
    origin: server.url.origin,
    releaseB: () => releaseB.resolve(),
    stop: async () => {
      clearTimeout(timer)
      releaseB.resolve()
      for (const controller of controllers) {
        try {
          controller.close()
        } catch {
          // Ignore if already closed.
        }
      }
      await server.stop(true)
    },
  }
}

interface ServiceStreamCase {
  name: "chat" | "messages"
  apiType: "chatCompletions" | "messages"
  requestModel: string
  invokedModel: string
  firstChunk: string
  eofStream: string
  expectedEofCount: number
  callService: (content: string, clientSignal?: AbortSignal) => Promise<unknown>
}

const serviceCases: Array<ServiceStreamCase> = [
  {
    name: "chat",
    apiType: "chatCompletions",
    requestModel: "gpt-5.4",
    invokedModel: "gpt-5.4-stream-actual",
    firstChunk: chatSseChunk({
      model: "gpt-5.4-stream-actual",
      content: "hello",
    }),
    eofStream:
      chatSseChunk({
        model: "gpt-5.4-stream-actual",
        content: "done",
        finishReason: "stop",
      }) + "data: [DONE]\n\n",
    expectedEofCount: 2,
    callService: (content, clientSignal) =>
      createChatCompletions(
        {
          model: "gpt-5.4",
          messages: [{ role: "user", content }],
          stream: true,
        },
        clientSignal ? { clientSignal } : undefined,
      ),
  },
  {
    name: "messages",
    apiType: "messages",
    requestModel: "claude-sonnet-4",
    invokedModel: "claude-sonnet-4-202601",
    firstChunk: messagesStartSse("claude-sonnet-4-202601"),
    eofStream: messagesStartSse("claude-sonnet-4-202601") + messagesStopSse(),
    expectedEofCount: 2,
    callService: (content, clientSignal) =>
      createMessages(
        {
          model: "claude-sonnet-4",
          max_tokens: 128,
          messages: [{ role: "user", content }],
          stream: true,
        },
        undefined,
        clientSignal ? { clientSignal } : {},
      ),
  },
]

beforeEach(() => {
  originalConfig = readEditableConfigFromDisk()
  writeConfigToDisk({
    ...originalConfig,
    telemetry: true,
  })
  reloadConfig()

  state.copilotToken = "test-copilot-token"
  state.githubToken = "test-github-token"
  state.copilotApiUrl = undefined
  state.accountType = "individual"
  state.vsCodeVersion = "1.0.0"
  state.interactionId = "test-interaction-id"
  state.forceAgent = false
  state.models = undefined
  state.copilotTelemetryEnabled = false
  clearSmartAgentCache()

  successTelemetryCalls = []
  panelTelemetryCalls = 0
  ghostTelemetryCalls = 0
  feedbackTelemetryCalls = 0
  postResponseTelemetryCalls = 0

  spyOn(Math, "random").mockReturnValue(0.05)
  spyOn(autoSession, "getAutoSessionForModel").mockResolvedValue(undefined)
  spyOn(telemetryModule, "trackRequestSent").mockImplementation(() => {})
  spyOn(telemetryModule, "trackResponseError").mockImplementation(() => {})
  spyOn(telemetryModule, "trackResponseSuccess").mockImplementation((opts) => {
    successTelemetryCalls.push(opts)
  })
  spyOn(telemetryModule, "trackPanelRequest").mockImplementation(() => {
    panelTelemetryCalls += 1
  })
  spyOn(telemetryModule, "trackGhostTextShown").mockImplementation(() => {
    ghostTelemetryCalls += 1
  })
  spyOn(telemetryModule, "scheduleFeedbackEvents").mockImplementation(() => {
    feedbackTelemetryCalls += 1
  })
  spyOn(telemetryModule, "schedulePostResponseEvents").mockImplementation(
    () => {
      postResponseTelemetryCalls += 1
    },
  )
})

afterEach(() => {
  mock.restore()
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
  state.accountType = originalState.accountType
  state.copilotApiUrl = originalState.copilotApiUrl
  state.copilotTelemetryEnabled = originalState.copilotTelemetryEnabled
  state.copilotToken = originalState.copilotToken
  state.forceAgent = originalState.forceAgent
  state.githubToken = originalState.githubToken
  state.interactionId = originalState.interactionId
  state.models = originalState.models
  state.vsCodeVersion = originalState.vsCodeVersion
  clearSmartAgentCache()
  writeConfigToDisk(originalConfig)
  reloadConfig()
})

describe.each(serviceCases)("Copilot $name stream lifecycle", (serviceCase) => {
  test("iterator.return after the first event cancels and releases reader and aborts upstream without clientSignal", async () => {
    const requestIdHeader = `gh-req-${serviceCase.name}-early`
    const upstream = installMockSseFetch({
      mode: "open",
      firstChunk: serviceCase.firstChunk,
      requestIdHeader,
    })

    const result = await serviceCase.callService("early")
    const stream = requireAsyncStream(result)

    expect(getAttachedPremiumInfo(result)).toEqual({
      remaining: 106.5,
      total: 300,
    })
    expect(getAttachedResponseHeaders(result)?.get("x-github-request-id")).toBe(
      requestIdHeader,
    )

    const iterator = stream[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.done).toBe(false)
    if (first.done) {
      throw new Error("Expected first SSE event before iterator completion")
    }
    expect(first.value.data).toContain(serviceCase.invokedModel)

    await iterator.return?.()

    expect(upstream.cancelledBodies).toBe(1)
    expect(upstream.body?.locked).toBe(false)
    expect(upstream.signal?.aborted).toBe(true)
    expect(successTelemetryCalls).toHaveLength(1)
    expect(successTelemetryCalls[0]).toMatchObject({
      apiType: serviceCase.apiType,
      finishReason: "stream",
      model: serviceCase.requestModel,
      modelInvoked: serviceCase.invokedModel,
      gitHubRequestId: requestIdHeader,
    })
    expect(panelTelemetryCalls).toBe(1)
    expect(ghostTelemetryCalls).toBe(1)
    expect(feedbackTelemetryCalls).toBe(1)
    expect(postResponseTelemetryCalls).toBe(1)
  })

  test("normal EOF releases reader without aborting upstream and preserves metadata and telemetry", async () => {
    const requestIdHeader = `gh-req-${serviceCase.name}-eof`
    const upstream = installMockSseFetch({
      mode: "eof",
      firstChunk: serviceCase.eofStream,
      requestIdHeader,
    })

    const result = await serviceCase.callService("eof")
    const received: Array<ServerSentEventMessage> = []
    for await (const event of requireAsyncStream(result)) {
      received.push(event)
    }

    expect(received).toHaveLength(serviceCase.expectedEofCount)
    expect(upstream.body?.locked).toBe(false)
    expect(upstream.cancelledBodies).toBe(0)
    expect(upstream.signal?.aborted).toBe(false)
    expect(getAttachedPremiumInfo(result)).toEqual({
      remaining: 106.5,
      total: 300,
    })
    expect(getAttachedResponseHeaders(result)?.get("x-github-request-id")).toBe(
      requestIdHeader,
    )
    expect(successTelemetryCalls).toHaveLength(1)
    expect(successTelemetryCalls[0]).toMatchObject({
      apiType: serviceCase.apiType,
      finishReason: "stream",
      modelInvoked: serviceCase.invokedModel,
    })
  })

  test("read error propagates while releasing reader and retaining captured telemetry", async () => {
    const readError = new Error(`${serviceCase.name} upstream stream broke`)
    const upstream = installMockSseFetch({
      mode: "error",
      firstChunk: serviceCase.firstChunk,
      error: readError,
    })

    const iterator = requireAsyncStream(await serviceCase.callService("err"))[
      Symbol.asyncIterator
    ]()
    expect((await iterator.next()).done).toBe(false)

    expect(await getRejectedError(iterator.next())).toBe(readError)
    expect(upstream.body?.locked).toBe(false)
    expect(successTelemetryCalls).toHaveLength(1)
    expect(successTelemetryCalls[0]?.modelInvoked).toBe(
      serviceCase.invokedModel,
    )
  })

  test("clientSignal abort rejects iteration, cancels and releases reader, and aborts upstream", async () => {
    const upstream = installMockSseFetch({
      mode: "open",
      firstChunk: serviceCase.firstChunk,
    })

    const client = new AbortController()
    const iterator = requireAsyncStream(
      await serviceCase.callService("abort", client.signal),
    )[Symbol.asyncIterator]()
    expect((await iterator.next()).done).toBe(false)

    const nextRejection = getRejectedError(iterator.next())
    const clientError = new Error(`client aborted ${serviceCase.name} stream`)
    client.abort(clientError)

    expect(await nextRejection).toBe(clientError)
    expect(upstream.signal?.aborted).toBe(true)
    expect(upstream.cancelledBodies).toBe(1)
    expect(upstream.body?.locked).toBe(false)
  })
})

describe("Copilot Messages [DONE] early break cleanup", () => {
  test("breaking after [DONE] cancels and releases reader when upstream keeps the stream open", async () => {
    const upstream = installMockSseFetch({
      mode: "open",
      firstChunk:
        messagesStartSse("claude-sonnet-4-done")
        + messagesStopSse()
        + "data: [DONE]\n\n",
      requestIdHeader: "gh-req-msg-done",
    })

    const stream = requireAsyncStream(
      await createMessages(
        {
          model: "claude-sonnet-4",
          max_tokens: 128,
          messages: [{ role: "user", content: "hi" }],
          stream: true,
        },
        undefined,
      ),
    )

    const seenEvents: Array<string | undefined> = []
    for await (const event of stream) {
      if (event.data === "[DONE]") break
      seenEvents.push(event.event)
    }

    expect(seenEvents).toEqual(["message_start", "message_stop"])
    expect(upstream.cancelledBodies).toBe(1)
    expect(upstream.body?.locked).toBe(false)
    expect(upstream.signal?.aborted).toBe(true)
    expect(successTelemetryCalls).toHaveLength(1)
    expect(successTelemetryCalls[0]?.modelInvoked).toBe("claude-sonnet-4-done")
  })

  test("native Messages route breaking on [DONE] cancels and releases upstream reader", async () => {
    const upstream = installMockSseFetch({
      mode: "open",
      firstChunk:
        messagesStartSse("claude-sonnet-4-route")
        + messagesDeltaSse("ok")
        + messagesStopSse()
        + "data: [DONE]\n\n",
      requestIdHeader: "gh-req-msg-route-done",
    })

    const payload: AnthropicMessagesPayload = {
      model: "claude-sonnet-4",
      max_tokens: 128,
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }
    const app = new Hono()
    app.post("/v1/messages", (c) =>
      handleWithMessagesApi(c, payload, {
        logger: consola.withTag("test-messages-cleanup"),
        requestId: "req-native-msg-done",
        sessionId: "sess-native-msg-done",
      }),
    )

    const response = await app.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    const bodyText = await response.text()

    expect(response.status).toBe(200)
    expect(response.headers.get("x-github-request-id")).toBe(
      "gh-req-msg-route-done",
    )
    expect(bodyText).toContain("event: message_start")
    expect(bodyText).toContain("event: message_stop")
    expect(upstream.cancelledBodies).toBe(1)
    expect(upstream.body?.locked).toBe(false)
    expect(upstream.signal?.aborted).toBe(true)
  })
})

describe("Existing Chat HTTP consumers preserve normal and error streaming", () => {
  test("Chat Completions, Messages-to-Chat, and Responses-to-Chat keep headers and in-stream error propagation", async () => {
    const normalSse =
      chatSseChunk({ content: "hi" })
      + chatSseChunk({ finishReason: "stop" })
      + "data: [DONE]\n\n"
    const errorSse =
      chatSseChunk({ content: "partial" })
      + `event: error\ndata: ${JSON.stringify({
        error: {
          type: "server_error",
          code: "model_failure",
          message: "upstream stream failure",
        },
      })}\n\n`

    const chatApp = new Hono()
    chatApp.post("/v1/chat/completions", handleCompletion)

    const chatOkUpstream = installMockSseFetch({
      mode: "eof",
      firstChunk: normalSse,
      requestIdHeader: "gh-chat-ok",
    })
    const chatOkRes = await chatApp.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.4",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    })
    const chatOkText = await chatOkRes.text()
    expect(chatOkRes.status).toBe(200)
    expect(chatOkRes.headers.get("x-github-request-id")).toBe("gh-chat-ok")
    expect(chatOkText).toContain('"content":"hi"')
    expect(chatOkText).toContain("data: [DONE]")
    expect(chatOkUpstream.body?.locked).toBe(false)

    const chatErrUpstream = installMockSseFetch({
      mode: "eof",
      firstChunk: errorSse,
      requestIdHeader: "gh-chat-err",
    })
    const chatErrRes = await chatApp.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.4",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    })
    const chatErrText = await chatErrRes.text()
    expect(chatErrRes.headers.get("x-github-request-id")).toBe("gh-chat-err")
    expect(chatErrText).toContain("event: error")
    expect(chatErrText).toContain("upstream stream failure")
    expect(chatErrUpstream.body?.locked).toBe(false)

    const msgToChatPayload: AnthropicMessagesPayload = {
      model: "gpt-5.4",
      max_tokens: 128,
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }
    const msgApp = new Hono()
    msgApp.post("/v1/messages", (c) =>
      handleWithChatCompletions(c, msgToChatPayload, {
        logger: consola.withTag("test-msg-to-chat"),
        requestId: "req-msg-to-chat",
        sessionId: "sess-msg-to-chat",
      }),
    )

    const msgErrUpstream = installMockSseFetch({
      mode: "eof",
      firstChunk: errorSse,
      requestIdHeader: "gh-msg-chat-err",
    })
    const msgErrRes = await msgApp.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(msgToChatPayload),
    })
    const msgErrText = await msgErrRes.text()
    expect(msgErrRes.headers.get("x-github-request-id")).toBe("gh-msg-chat-err")
    expect(msgErrText).toContain("event: error")
    expect(msgErrText).toContain("upstream stream failure")
    expect(msgErrUpstream.body?.locked).toBe(false)

    const respToChatPayload: ResponsesPayload = {
      model: "gpt-5.4",
      input: "hi",
      stream: true,
    }
    const respApp = new Hono()
    respApp.post("/v1/responses", (c) =>
      handleResponsesViaChatCompletions(c, {
        payload: respToChatPayload,
        clientSignal: c.req.raw.signal,
        requestId: "req-resp-to-chat",
        sessionId: "sess-resp-to-chat",
      }),
    )

    const respErrUpstream = installMockSseFetch({
      mode: "eof",
      firstChunk: errorSse,
      requestIdHeader: "gh-resp-chat-err",
    })
    const respErrRes = await respApp.request("/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(respToChatPayload),
    })
    const respErrText = await respErrRes.text()
    expect(respErrRes.headers.get("x-github-request-id")).toBe(
      "gh-resp-chat-err",
    )
    expect(respErrText).toContain("event: response.failed")
    expect(respErrText).toContain("upstream stream failure")
    expect(respErrUpstream.body?.locked).toBe(false)
  })
})

describe("Loopback concurrent stream cleanup", () => {
  test.each([
    {
      name: "Chat",
      aTag: "request-a",
      bTag: "request-b",
      aFirst: chatSseChunk({
        id: "chatcmpl-a",
        model: "gpt-5.4-a",
        content: "a-first",
      }),
      bFirst: chatSseChunk({
        id: "chatcmpl-b",
        model: "gpt-5.4-b",
        content: "b-first",
      }),
      bRest:
        chatSseChunk({
          id: "chatcmpl-b",
          model: "gpt-5.4-b",
          content: "b-second",
          finishReason: "stop",
        }) + "data: [DONE]\n\n",
      headerPrefix: "gh-loopback-chat",
      callService: (content: string) =>
        createChatCompletions({
          model: "gpt-5.4",
          messages: [{ role: "user", content }],
          stream: true,
        }),
      assertFirst: (
        firstA: ServerSentEventMessage | undefined,
        firstB: ServerSentEventMessage | undefined,
      ) => {
        expect(firstA?.data).toContain("a-first")
        expect(firstB?.data).toContain("b-first")
      },
      assertRemainingB: (remaining: Array<ServerSentEventMessage>) => {
        expect(remaining).toHaveLength(2)
        expect(remaining[0]?.data).toContain("b-second")
        expect(remaining[1]?.data).toBe("[DONE]")
      },
    },
    {
      name: "Messages",
      aTag: "msg-a",
      bTag: "msg-b",
      aFirst: messagesStartSse("claude-sonnet-4-a"),
      bFirst: messagesStartSse("claude-sonnet-4-b"),
      bRest: messagesDeltaSse("b-complete") + messagesStopSse(),
      headerPrefix: "gh-loopback-msg",
      callService: (content: string) =>
        createMessages(
          {
            model: "claude-sonnet-4",
            max_tokens: 128,
            messages: [{ role: "user", content }],
            stream: true,
          },
          undefined,
        ),
      assertFirst: (
        firstA: ServerSentEventMessage | undefined,
        firstB: ServerSentEventMessage | undefined,
      ) => {
        expect(firstA?.event).toBe("message_start")
        expect(firstB?.event).toBe("message_start")
      },
      assertRemainingB: (remaining: Array<ServerSentEventMessage>) => {
        expect(remaining.map((item) => item.event)).toEqual([
          "content_block_delta",
          "message_stop",
        ])
      },
    },
  ])(
    "$name: request A early return aborts only A on loopback server while B completes",
    async (loopbackCase) => {
      const pair = startLoopbackPairServer({
        isRequestA: (tag) => tag === loopbackCase.aTag,
        aFirst: loopbackCase.aFirst,
        bFirst: loopbackCase.bFirst,
        bRest: loopbackCase.bRest,
        headerPrefix: loopbackCase.headerPrefix,
      })

      try {
        ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
          originalFetch
        state.copilotApiUrl = pair.origin

        const [resultA, resultB] = await Promise.all([
          loopbackCase.callService(loopbackCase.aTag),
          loopbackCase.callService(loopbackCase.bTag),
        ])

        const iterA = requireAsyncStream(resultA)[Symbol.asyncIterator]()
        const iterB = requireAsyncStream(resultB)[Symbol.asyncIterator]()

        const firstA = await Promise.race([iterA.next(), pair.deadline])
        const firstB = await Promise.race([iterB.next(), pair.deadline])
        expect(firstA.done).toBe(false)
        expect(firstB.done).toBe(false)
        loopbackCase.assertFirst(
          firstA.done ? undefined : firstA.value,
          firstB.done ? undefined : firstB.value,
        )

        await iterA.return?.()
        await Promise.race([pair.abortedA, pair.deadline])
        expect(pair.isBAborted()).toBe(false)

        pair.releaseB()
        const remainingB: Array<ServerSentEventMessage> = []
        while (true) {
          const next = await Promise.race([iterB.next(), pair.deadline])
          if (next.done) break
          remainingB.push(next.value)
        }

        loopbackCase.assertRemainingB(remainingB)
        expect(pair.isBAborted()).toBe(false)
      } finally {
        await pair.stop()
      }
    },
  )
})
