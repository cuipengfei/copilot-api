import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import { events } from "fetch-event-stream"
import { Hono } from "hono"
import { SSEStreamingApi, type SSEMessage } from "hono/streaming"

import {
  readEditableConfigFromDisk,
  reloadConfig,
  setProviderConfig,
  writeConfigToDisk,
  type AppConfig,
  type ResolvedProviderConfig,
} from "@copilot-api/runtime/config"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import type { ChatCompletionsPayload } from "~/lib/types/chat-completions"
import { handleProviderChatCompletionsForProvider } from "~/routes/provider/chat-completions/handler"
import {
  handleOpenAICompatibleProviderMessages,
  streamOpenAICompatibleProviderMessages,
} from "~/routes/provider/messages/handlers/openai-compatible"
import { formatChatSseChunk } from "./fixtures/stream-lifecycle"

const TEST_PROVIDER = "test-openai"
const TEST_PROVIDER_BASE_URL = "http://127.0.0.1:19999"
const GENERIC_ANTHROPIC_STREAM_ERROR = {
  type: "error",
  error: {
    type: "api_error",
    message:
      "An unexpected error occurred during streaming, retry your request.",
  },
}

const originalFetch = globalThis.fetch
let originalConfig: AppConfig

const createProviderConfig = (
  baseUrl = TEST_PROVIDER_BASE_URL,
): ResolvedProviderConfig => ({
  name: TEST_PROVIDER,
  type: "openai-compatible",
  baseUrl,
  apiKey: "test-provider-key",
  authType: "authorization",
})

const chatChunkSse = formatChatSseChunk.bind(undefined, {
  id: "chatcmpl-provider-1",
  model: "provider-model",
})

const getOriginalWriteSSE = (): ((
  this: SSEStreamingApi,
  message: SSEMessage,
) => Promise<void>) => {
  const descriptor = Object.getOwnPropertyDescriptor(
    SSEStreamingApi.prototype,
    "writeSSE",
  )
  if (typeof descriptor?.value !== "function") {
    throw new Error("Expected SSEStreamingApi.prototype.writeSSE to exist")
  }
  return descriptor.value as (
    this: SSEStreamingApi,
    message: SSEMessage,
  ) => Promise<void>
}

const extractSseErrorPayload = async (bodyText: string): Promise<unknown> => {
  for await (const event of events(new Response(bodyText))) {
    if (event.event === "error") {
      if (event.data === undefined) {
        throw new Error("Expected SSE error event to include data")
      }
      return JSON.parse(event.data) as unknown
    }
  }
  throw new Error(`Expected SSE error event in response body: ${bodyText}`)
}

const installMockProviderFetch = (options: {
  mode: "open" | "eof" | "error"
  firstChunk: string
  error?: Error
  requestIdHeader: string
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
            "x-request-id": options.requestIdHeader,
          },
        }),
      )
    },
  ) as unknown as typeof fetch

  return tracker
}

const startLoopbackPairServer = (options: { aTag: string; label: string }) => {
  const encoder = new TextEncoder()
  const abortedA = Promise.withResolvers<void>()
  const releaseB = Promise.withResolvers<void>()
  let abortedB = false
  const controllers: Array<ReadableStreamDefaultController<Uint8Array>> = []
  const deadline = Promise.withResolvers<never>()
  const timer = setTimeout(
    () =>
      deadline.reject(
        new Error(`Provider ${options.label} loopback concurrency timed out`),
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
      const isA = body.messages?.[0]?.content === options.aTag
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
              encoder.encode(
                chatChunkSse({
                  id: isA ? "prov-a" : "prov-b",
                  content: isA ? "alpha-first" : "beta-first",
                }),
              ),
            )
            if (isA) return
            await releaseB.promise
            controller.enqueue(
              encoder.encode(
                chatChunkSse({
                  id: "prov-b",
                  content: "beta-second",
                  finishReason: "stop",
                }) + "data: [DONE]\n\n",
              ),
            )
            controller.close()
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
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

interface ProviderRouteCase {
  name: "chat-completions" | "openai-compatible-messages"
  path: string
  createApp: (baseUrl: string) => Hono
  createRequestBody: (content: string) => Record<string, unknown>
  shouldFailEarlyWrite: (message: SSEMessage) => boolean
  assertEarlyExitBody?: (bodyText: string) => Promise<void>
  assertReadErrorBody: (bodyText: string) => Promise<void>
  assertEofBody: (bodyText: string) => void
  assertLoopbackBComplete: (bodyText: string) => void
}

const providerRouteCases: Array<ProviderRouteCase> = [
  {
    name: "chat-completions",
    path: "/v1/chat/completions",
    createApp: () => {
      const app = new Hono()
      app.post("/v1/chat/completions", async (c) => {
        const payload = await c.req.json<ChatCompletionsPayload>()
        return await handleProviderChatCompletionsForProvider(c, {
          payload,
          provider: TEST_PROVIDER,
        })
      })
      return app
    },
    createRequestBody: (content) => ({
      model: "provider-model",
      messages: [{ role: "user", content }],
      stream: true,
    }),
    shouldFailEarlyWrite: () => true,
    assertReadErrorBody: async (bodyText) => {
      expect(bodyText).toContain("before-failure")
      expect(await extractSseErrorPayload(bodyText)).toMatchObject({
        error: {
          type: "api_error",
          code: "upstream_stream_error",
        },
      })
    },
    assertEofBody: (bodyText) => {
      expect(bodyText).toContain('"content":"ok"')
      expect(bodyText).toContain("data: [DONE]")
    },
    assertLoopbackBComplete: (bodyText) => {
      expect(bodyText).toContain("beta-first")
      expect(bodyText).toContain("beta-second")
      expect(bodyText).toContain("data: [DONE]")
    },
  },
  {
    name: "openai-compatible-messages",
    path: "/v1/messages",
    createApp: (baseUrl) => {
      const providerConfig = createProviderConfig(baseUrl)
      const app = new Hono()
      app.post("/v1/messages", async (c) => {
        const payload = await c.req.json<AnthropicMessagesPayload>()
        return await handleOpenAICompatibleProviderMessages(c, {
          modelConfig: undefined,
          payload,
          provider: TEST_PROVIDER,
          providerConfig,
        })
      })
      return app
    },
    createRequestBody: (content) => ({
      model: "provider-model",
      max_tokens: 128,
      messages: [{ role: "user", content }],
      stream: true,
    }),
    shouldFailEarlyWrite: (message) => message.event === "content_block_delta",
    assertEarlyExitBody: async (bodyText) => {
      expect(await extractSseErrorPayload(bodyText)).toEqual(
        GENERIC_ANTHROPIC_STREAM_ERROR,
      )
    },
    assertReadErrorBody: async (bodyText) => {
      expect(bodyText).toContain("before-failure")
      expect(await extractSseErrorPayload(bodyText)).toEqual(
        GENERIC_ANTHROPIC_STREAM_ERROR,
      )
    },
    assertEofBody: (bodyText) => {
      expect(bodyText).toContain("ok")
      expect(bodyText).toContain("event: message_stop")
    },
    assertLoopbackBComplete: (bodyText) => {
      expect(bodyText).toContain("beta-first")
      expect(bodyText).toContain("beta-second")
      expect(bodyText).toContain("event: message_stop")
    },
  },
]

beforeEach(() => {
  originalConfig = readEditableConfigFromDisk()
  setProviderConfig(TEST_PROVIDER, {
    type: "openai-compatible",
    baseUrl: TEST_PROVIDER_BASE_URL,
    apiKey: "test-provider-key",
    authType: "authorization",
    enabled: true,
  })
})

afterEach(() => {
  mock.restore()
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
  writeConfigToDisk(originalConfig)
  reloadConfig()
})

describe.each(providerRouteCases)(
  "Provider $name stream cleanup",
  (routeCase) => {
    test("early exit in stream loop cancels and releases upstream reader and aborts upstream without clientSignal", async () => {
      const requestIdHeader = `prov-${routeCase.name}-early`
      const upstream = installMockProviderFetch({
        mode: "open",
        firstChunk: chatChunkSse({ content: "first-chunk" }),
        requestIdHeader,
      })

      const sinkError = new Error(`downstream ${routeCase.name} sink closed`)
      const originalConsoleError = console.error.bind(console)
      spyOn(console, "error").mockImplementation((...args: Array<unknown>) => {
        if (args[0] === sinkError) return
        originalConsoleError(...args)
      })

      const originalWriteSSE = getOriginalWriteSSE()
      let failedOnce = false
      spyOn(SSEStreamingApi.prototype, "writeSSE").mockImplementation(function (
        this: SSEStreamingApi,
        message: SSEMessage,
      ) {
        if (!failedOnce && routeCase.shouldFailEarlyWrite(message)) {
          failedOnce = true
          return Promise.reject(sinkError)
        }
        return originalWriteSSE.call(this, message)
      })

      const app = routeCase.createApp(TEST_PROVIDER_BASE_URL)
      const response = await app.request(routeCase.path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(routeCase.createRequestBody("hi")),
      })
      const bodyText = await response.text()

      expect(response.headers.get("x-request-id")).toBe(requestIdHeader)
      await routeCase.assertEarlyExitBody?.(bodyText)
      expect(upstream.cancelledBodies).toBe(1)
      expect(upstream.body?.locked).toBe(false)
      expect(upstream.signal?.aborted).toBe(true)
    })

    test("upstream read failure emits structured error event and releases upstream stream", async () => {
      const requestIdHeader = `prov-${routeCase.name}-read-err`
      const upstream = installMockProviderFetch({
        mode: "error",
        firstChunk: chatChunkSse({ content: "before-failure" }),
        error: new Error(`provider ${routeCase.name} upstream read error`),
        requestIdHeader,
      })

      const app = routeCase.createApp(TEST_PROVIDER_BASE_URL)
      const response = await app.request(routeCase.path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(routeCase.createRequestBody("hi")),
      })
      const bodyText = await response.text()

      expect(response.status).toBe(200)
      expect(response.headers.get("x-request-id")).toBe(requestIdHeader)
      await routeCase.assertReadErrorBody(bodyText)
      expect(upstream.body?.locked).toBe(false)
    })

    test("normal EOF releases upstream stream without aborting upstream", async () => {
      const requestIdHeader = `prov-${routeCase.name}-eof`
      const upstream = installMockProviderFetch({
        mode: "eof",
        firstChunk:
          chatChunkSse({ content: "ok", finishReason: "stop" })
          + "data: [DONE]\n\n",
        requestIdHeader,
      })

      const app = routeCase.createApp(TEST_PROVIDER_BASE_URL)
      const response = await app.request(routeCase.path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(routeCase.createRequestBody("hi")),
      })
      const bodyText = await response.text()

      expect(response.status).toBe(200)
      expect(response.headers.get("x-request-id")).toBe(requestIdHeader)
      routeCase.assertEofBody(bodyText)
      expect(upstream.cancelledBodies).toBe(0)
      expect(upstream.body?.locked).toBe(false)
      expect(upstream.signal?.aborted).toBe(false)
    })

    test("loopback early exit aborts request A while concurrent request B completes", async () => {
      const aTag = `prov-${routeCase.name}-a`
      const bTag = `prov-${routeCase.name}-b`
      const bFirstDelivered = Promise.withResolvers<void>()
      const pair = startLoopbackPairServer({ aTag, label: routeCase.name })

      try {
        setProviderConfig(TEST_PROVIDER, {
          type: "openai-compatible",
          baseUrl: pair.origin,
          apiKey: "test-provider-key",
          authType: "authorization",
          enabled: true,
        })

        const sinkError = new Error(
          `downstream provider ${routeCase.name} A failed`,
        )
        const originalConsoleError = console.error.bind(console)
        spyOn(console, "error").mockImplementation(
          (...args: Array<unknown>) => {
            if (args[0] === sinkError) return
            originalConsoleError(...args)
          },
        )

        const originalWriteSSE = getOriginalWriteSSE()
        spyOn(SSEStreamingApi.prototype, "writeSSE").mockImplementation(
          function (this: SSEStreamingApi, message: SSEMessage) {
            if (
              typeof message.data === "string"
              && message.data.includes("alpha-first")
            ) {
              return Promise.reject(sinkError)
            }
            const writeResult = originalWriteSSE.call(this, message)
            if (
              typeof message.data === "string"
              && message.data.includes("beta-first")
            ) {
              bFirstDelivered.resolve()
            }
            return writeResult
          },
        )

        const app = routeCase.createApp(pair.origin)
        const [resA, resB] = await Promise.all([
          app.request(routeCase.path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(routeCase.createRequestBody(aTag)),
          }),
          app.request(routeCase.path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(routeCase.createRequestBody(bTag)),
          }),
        ])

        const resATextPromise = resA.text()
        const resBTextPromise = resB.text()
        void resATextPromise.catch(() => "")
        void resBTextPromise.catch(() => "")

        await Promise.race([
          Promise.all([
            resATextPromise,
            pair.abortedA,
            bFirstDelivered.promise,
          ]),
          pair.deadline,
        ])
        expect(pair.isBAborted()).toBe(false)

        pair.releaseB()
        const textB = await Promise.race([resBTextPromise, pair.deadline])
        routeCase.assertLoopbackBComplete(textB)
        expect(pair.isBAborted()).toBe(false)
      } finally {
        await pair.stop()
      }
    })
  },
)

describe("streamOpenAICompatibleProviderMessages direct response cleanup", () => {
  test("read failure emits generic Anthropic error event and releases response body lock", async () => {
    const encoder = new TextEncoder()
    const readError = new Error("direct provider messages stream failed")
    let pullCount = 0
    const upstreamBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1
        if (pullCount === 1) {
          controller.enqueue(
            encoder.encode(chatChunkSse({ content: "before-direct-failure" })),
          )
          return
        }
        controller.error(readError)
      },
    })
    const upstreamResponse = new Response(upstreamBody, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "x-request-id": "prov-msg-direct-read-err",
      },
    })

    const payload: AnthropicMessagesPayload = {
      model: "provider-model",
      max_tokens: 128,
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }
    const app = new Hono()
    app.post("/v1/messages", (c) =>
      streamOpenAICompatibleProviderMessages({
        c,
        modelConfig: undefined,
        payload,
        pricingCurrency: undefined,
        provider: TEST_PROVIDER,
        upstreamResponse,
      }),
    )

    const response = await app.request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    const bodyText = await response.text()

    expect(response.status).toBe(200)
    expect(response.headers.get("x-request-id")).toBe(
      "prov-msg-direct-read-err",
    )
    expect(bodyText).toContain("before-direct-failure")
    expect(await extractSseErrorPayload(bodyText)).toEqual(
      GENERIC_ANTHROPIC_STREAM_ERROR,
    )
    expect(upstreamBody.locked).toBe(false)
  })
})
